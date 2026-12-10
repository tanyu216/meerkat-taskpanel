/**
 * B27 · the waiting queue's projection (R12x).
 *
 * Authority: `design/BLOCKS.md` B27, `design/DESIGN.md` §30. The view answers
 * one question — "what is on *my* side" — and the projection is the whole of it,
 * as pure functions, so the order and the fields a row owes can be asserted
 * without a browser.
 *
 * Four rules are load-bearing:
 *
 *   * **Oldest first.** The queue's top row has waited longest, so the list reads
 *     as an overdue-first inbox. B26's feed is deliberately the reverse — a
 *     chronology — and the reversal is the point: newest-first would hide the item
 *     that has waited five days behind the one that arrived a minute ago.
 *   * **A row states only the instant it carries.** `since` is the moment the wait
 *     began — the human comment that triggered it when M1 has read one, the card's
 *     own last change otherwise — and it is both the row's `data-since` and the
 *     `datetime` its visible stamp is printed from, so the two cannot disagree.
 *   * **The reason is an attribute, the act is the copy.** `data-waiting-reason-kind`
 *     is `question` or `blocked` for the `awaiting` overlay, and `acceptance`
 *     for an `in_review` card whose own `acceptance_mode` is `human`; the chip's
 *     copy states the human's **act** (`waiting.action.<kind>` — Answer /
 *     Unblock / Accept), while the attribute keeps the state for the dot's
 *     colour and for a reader that needs the semantic value. A second line
 *     carries the **ask**: the triggering question's first sentence, or the
 *     delivery round and its acceptance count.
 *   * **The row names the tab it opens.** `tab` is where a click on the row
 *     lands in B09: an acceptance row opens the drawer's Acceptance panel (the
 *     delivery the reader is being asked to judge), every other reason opens
 *     Activity (the question and the box that answers it). The drawer's own
 *     status-only rule cannot know this — a delivered card is `in_review`, which
 *     the old rule sent to Details — so the intent rides the row and the drawer
 *     consumes it once (`stores/board.js#consumeDetailIntent`).
 *
 * **One data note, stated rather than papered over.** The core's awaiting
 * categories are `E1`–`E5` (`src/core/domain/enums.mjs#AWAITING_REASONS`), and
 * every one of them is a question put to a human. A loop hold is the second
 * producer: a `blocked` card whose `blocked_reason` is `decision`
 * (`isBlockedDecision`) carries the loop's question and is owed the same answer
 * plus the move that releases it. The category itself is not lost: the **card**
 * keeps saying which of the five it is (`[data-waiting-reason="E1"]`, on the
 * badge's own `title`), which is where M1 put it.
 *
 * The time ladder is B26's, imported rather than restated — B27 asks for "one
 * time vocabulary" across the two views, and a second copy of the same ladder is
 * exactly how the two would drift apart.
 */
import { kindLabel } from "./actor-kind.js";
import { feedTime } from "./activity-feed.js";
import { ACCEPTANCE_MODE, AWAITING, AWAITING_CATEGORIES, BLOCKED_REASON, COMMENT_KIND, HUMAN_KIND, STATUS, TASK_KIND } from "./board-enums.js";
import { identifierText } from "./identifier.js";

/**
 * B27's reason domain.
 *
 * `question` and `blocked` are the `awaiting` overlay's two readings; M6 adds
 * `acceptance` — an `in_review` card whose own `acceptance_mode` is `human`, so
 * a person must close it. It shares the view (both are "on my side") but not
 * the trigger: nothing was asked, a delivery is waiting.
 */
export const WAITING_REASON_KINDS = Object.freeze(["question", "blocked", "acceptance"]);

/**
 * Does this card still have acceptance work for a human?
 *
 * Two claims, both read from the wire and neither re-derived here:
 *
 *   * the card's own `acceptance_mode` is `human` — only that mode waits for a
 *     person (0038);
 *   * the board says it is **ready** — `acceptance_ready` is derived server-side
 *     by `core/commands/acceptance.mjs#acceptanceReady` from the same gates the
 *     `in_review → done` move enforces (terminal children, current-round review
 *     evidence, finished review for `human`).
 *
 * Keeping the derivation on the board is the point: the old client twin read
 * "no open review card" as "ready", so a card delivered before the loop created
 * its review card — or whose review was canceled — was listed as acceptable and
 * refused on the click (TP-0242). A client that only reads the field cannot
 * disagree with the gate.
 *
 * @param {object} task a wire task
 * @returns {boolean}
 */
export function isAcceptanceWaiting(task) {
  return task?.acceptance_mode === ACCEPTANCE_MODE.HUMAN && task?.acceptance_ready === true;
}

/**
 * The cards a human still has to accept, oldest first (the queue's own order
 * applies later).
 *
 * @param {object[]} tasks the queue reading (the non-terminal set)
 * @returns {object[]}
 */
export function acceptanceWaitingTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter(isAcceptanceWaiting);
}

/** The instant an acceptance wait began: the delivery that put it in review. */
export function acceptanceSinceOf(task) {
  return task?.status_changed_at ?? task?.updated_at ?? "";
}

/**
 * The comment a waiting row is showing: the newest `question`, else the newest
 * human comment (the M1 reading, for a card that predates the kind).
 *
 * Mirrors `src/core/domain/awaiting.mjs#payloadOf` — the web cannot import
 * `src/`, so this is a copy held in step by `test/web/waiting.queue.test.mjs`.
 *
 * @param {object[]} comments wire comments (`kind`, `author_kind`, …)
 * @returns {object|null}
 */
export function payloadCommentOf(comments) {
  const list = Array.isArray(comments) ? comments : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.kind === COMMENT_KIND.QUESTION) return list[i];
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.author_kind === HUMAN_KIND) return list[i];
  }
  return null;
}

/** The awaiting categories the core writes — declared once in `board-enums.js`. */
export { AWAITING_CATEGORIES };

/**
 * Extract the E1–E5 escalation gate when a waiting task records one.
 *
 * @param {{awaiting_reason?: string|null}} [task]
 * @returns {string|null}
 */
function awaitingCategoryOf(task) {
  const raw = String(task?.awaiting_reason ?? "").trim();
  return AWAITING_CATEGORIES.includes(raw) ? raw : null;
}

/**
 * Remainder of a comment body past the first-sentence preview, so multi-line
 * options and rationale can render inline without altering `[data-waiting-preview]`.
 *
 * @param {unknown} body
 * @param {string} preview
 */
function bodyRestOf(body, preview) {
  const fullBody = String(body ?? "").trim();
  if (!fullBody || !preview || fullBody === preview) {
    return { fullBody, bodyRest: "", hasExtraBody: false };
  }
  const rest = fullBody.startsWith(preview) ? fullBody.slice(preview.length).trim() : fullBody;
  return { fullBody, bodyRest: rest, hasExtraBody: rest.length > 0 };
}

/**
 * A card the loop parked on a decision: `blocked` + `blocked_reason=decision`.
 *
 * The loop's rework/exhaustion holds land here, and a board comment alone does
 * not move a blocked card — the human owes an answer **and** the move. It shares
 * the queue with `awaiting` because the ball is on the human's side either way.
 *
 * @param {{status?: string, blocked_reason?: string|null}} [task]
 * @returns {boolean}
 */
export function isBlockedDecision(task) {
  return task?.status === STATUS.BLOCKED && task?.blocked_reason === BLOCKED_REASON.DECISION;
}

/**
 * The kind a card's awaiting category — or a blocked decision — maps to.
 *
 * @param {{status?: string, awaiting_reason?: string|null, blocked_reason?: string|null}} [task]
 * @returns {"question"|"blocked"}
 */
export function reasonKindOf(task) {
  if (isBlockedDecision(task)) return "blocked";
  const raw = String(task?.awaiting_reason ?? "").toLowerCase();
  return WAITING_REASON_KINDS.includes(raw) ? raw : "question";
}

/** The chip's copy key for a kind. */
export function reasonKeyOf(kind) {
  return `waiting.reason.${WAITING_REASON_KINDS.includes(kind) ? kind : "question"}`;
}

/** The normalised reason kind (`question` for anything the domain does not name). */
function normalisedKind(kind) {
  return WAITING_REASON_KINDS.includes(kind) ? kind : "question";
}

/**
 * The **act** the row asks of its reader — the chip's copy and the opener's
 * visible label. `reasonKey.<kind>` names the state; this names what the human
 * does about it (Answer / Unblock / Accept).
 *
 * @param {"question"|"blocked"|"acceptance"} kind
 */
export function actionKeyOf(kind) {
  return `waiting.action.${normalisedKind(kind)}`;
}

/**
 * The opener's accessible name for a kind. The verb is the action, never the
 * generic "Open": a screen reader hears what pressing the row does.
 *
 * @param {"question"|"blocked"|"acceptance"} kind
 */
export function openKeyOf(kind) {
  const normalised = normalisedKind(kind);
  if (normalised === "blocked") return "waiting.open.unblock";
  if (normalised === "acceptance") return "waiting.open.accept";
  return "waiting.open.answer";
}

/**
 * The first sentence of a comment — the text up to the first sentence-final
 * punctuation (`。．.！!？?`) or the first newline, whichever comes first,
 * punctuation included.
 *
 * Mirrors `src/core/domain/awaiting.mjs#firstSentence`; the web cannot import
 * from `src/`, so the rule is restated here and asserted against a fixture
 * rather than trusted to stay in step (`test/web/waiting.queue.test.mjs`).
 *
 * It lives in this projection rather than in `stores/board.js` because a row's
 * preview is a field of the row: `board.js` imports this module, so importing
 * back would close a cycle.
 *
 * @param {unknown} body
 * @returns {string}
 */
export function firstSentence(body) {
  const text = String(body ?? "");
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n" || "。．.！!？?".includes(ch)) return text.slice(0, i + 1).trim();
  }
  return text.trim();
}

/**
 * The drawer tab a row of this reason opens.
 *
 * The delivery being judged is on Acceptance; a question (or a block) is
 * answered on Activity, where the comment box is. The two must not be inferred
 * from status alone: a delivered card is `in_review`, which the drawer's old
 * status-only rule sent to Details.
 *
 * @param {"question"|"blocked"|"acceptance"} kind
 * @returns {"activity"|"acceptance"}
 */
export function tabForReason(kind) {
  return kind === "acceptance" ? "acceptance" : "activity";
}

/**
 * The instant a card's wait began: the triggering comment's own stamp when M1 has
 * read it, else the card's last change — never a clock read *here*, so a row is
 * reproducible.
 *
 * @param {{updated_at?: string}} task
 * @param {{created_at?: string}|null} payload
 */
export function sinceOf(task, payload) {
  return payload?.created_at ?? task?.updated_at ?? "";
}

/**
 * One awaiting card → one queue row.
 *
 * @param {object} task a wire task with the `awaiting` overlay
 * @param {{created_at?: string}|null} [payload] the comment that triggered it
 */
export function waitingRow(task, payload = null) {
  const reasonKind = reasonKindOf(task);
  const preview = firstSentence(payload?.body);
  const { fullBody, bodyRest, hasExtraBody } = bodyRestOf(payload?.body, preview);
  return {
    id: task.id,
    identifier: task.identifier,
    // R8 ③ — the cell is a character slice (`lib/identifier.js`), and the `title`
    // carries the whole value.
    display: identifierText(task.identifier),
    title: task.title ?? "",
    // "Who is waiting on you": the agent the card is parked on, not the human it
    // is parked *for*.
    actor: task.assignee?.display_name ?? "",
    // The design attribute's two values: is the assignee *not* the human?
    actorKind: kindLabel(task.assignee?.kind),
    // TP-0661 — the row is board-wide now, so it names the project it waits in
    // (`annotateProject` resolves the badge's prefix + name off the project list).
    projectId: task.project_id ?? null,
    priority: task.priority ?? "none",
    cardKind: task.role ?? task.kind ?? TASK_KIND.TASK,
    awaitingCategory: awaitingCategoryOf(task),
    blockedReason: task.status === STATUS.BLOCKED ? (task.blocked_reason ?? null) : null,
    deliveryRound: Number.isInteger(task.delivery_round) && task.delivery_round > 0 ? task.delivery_round : null,
    subtaskTotal: Number(task.subtask_total) || 0,
    subtaskDone: Number(task.subtask_done) || 0,
    labels: Array.isArray(task.labels) ? task.labels.slice(0, 3) : [],
    reasonKind,
    reasonKey: reasonKeyOf(reasonKind),
    // A question (or a block) is answered on Activity, where the composer is.
    tab: tabForReason(reasonKind),
    actionKey: actionKeyOf(reasonKind),
    openKey: openKeyOf(reasonKind),
    // The ask: the triggering comment's first sentence. The comment is already
    // read for `since`, so the preview costs no second request.
    preview,
    fullBody,
    bodyRest,
    hasExtraBody,
    previewKey: null,
    previewRound: null,
    previewCount: null,
    since: sinceOf(task, payload),
    payload: payload ?? null,
  };
}

/**
 * The queue: every awaiting card as a row, **oldest first**. Two rows that began
 * in the same instant keep the board's own order, so the list is stable across
 * re-reads.
 *
 * @param {object[]} tasks the awaiting cards (`stores/board.js#waitingTasks`)
 * @param {Record<string, object|null>} [payloads] task id → the triggering comment
 * @param {number} [now] epoch ms — injected by the tests, never by the app
 */
export function waitingRows(tasks, payloads = {}, now = Date.now()) {
  return (Array.isArray(tasks) ? tasks : [])
    .map((task) => waitingRow(task, payloads[task.id] ?? null))
    .map((row) => ({ ...row, stamp: feedTime(row.since, now) }))
    .sort((a, b) => (a.since === b.since ? 0 : a.since < b.since ? -1 : 1));
}

/**
 * The delivery round a wire card reached. A card in the acceptance queue has
 * been delivered at least once, so a wire with no `delivery_round` reads as
 * round 1 rather than printing `null` at the reader.
 */
function deliveryRoundOf(task) {
  return Number.isInteger(task?.delivery_round) && task.delivery_round > 0 ? task.delivery_round : 1;
}

/**
 * How many frozen acceptance items the card carries.
 *
 * TP-0475 — the list wire no longer ships the baseline itself; it carries the
 * count (`acceptance_count`). The drawer, which reads the item, still has the
 * array.
 */
function acceptanceCountOf(task) {
  if (Number.isInteger(task?.acceptance_count)) return task.acceptance_count;
  return Array.isArray(task?.acceptance) ? task.acceptance.length : 0;
}

/**
 * One acceptance card → one queue row. Same fields as an awaiting row, so the
 * view renders one table; `reasonKind` is what tells the two apart.
 *
 * @param {object} task a wire card whose `in_review` delivery is the human's
 */
export function acceptanceRow(task) {
  const round = deliveryRoundOf(task);
  return {
    id: task.id,
    identifier: task.identifier,
    display: identifierText(task.identifier),
    title: task.title ?? "",
    // The agent that delivered it, not the human it waits for.
    actor: task.assignee?.display_name ?? "",
    actorKind: kindLabel(task.assignee?.kind),
    projectId: task.project_id ?? null,
    priority: task.priority ?? "none",
    cardKind: task.role ?? task.kind ?? TASK_KIND.TASK,
    awaitingCategory: null,
    blockedReason: null,
    deliveryRound: round,
    subtaskTotal: Number(task.subtask_total) || 0,
    subtaskDone: Number(task.subtask_done) || 0,
    labels: Array.isArray(task.labels) ? task.labels.slice(0, 3) : [],
    reasonKind: "acceptance",
    reasonKey: reasonKeyOf("acceptance"),
    // The delivery the human must judge is on the drawer's Acceptance panel.
    tab: tabForReason("acceptance"),
    actionKey: actionKeyOf("acceptance"),
    openKey: openKeyOf("acceptance"),
    // The ask: the delivery round and how many acceptance items it carries.
    // Both are already on the list wire (`delivery_round`, `acceptance_count`);
    // no report read is added for the conclusion.
    preview: "",
    fullBody: "",
    bodyRest: "",
    hasExtraBody: false,
    previewKey: "waiting.preview.acceptance",
    previewRound: round,
    previewCount: acceptanceCountOf(task),
    since: acceptanceSinceOf(task),
    payload: null,
    kind: "acceptance",
  };
}

/**
 * Turn an **already-derived** acceptance set into rows.
 *
 * Separate from `acceptanceRows` because the predicate needs the *whole* board
 * reading (children and review cards) while the view may show only the rows an
 * assignee narrowing leaves. Re-running `acceptanceWaitingTasks` on the narrowed
 * list would judge a card against the cards that survived the filter — a child
 * assigned to another agent would silently count as resolved — so the narrow
 * step must happen **after** the derivation, on its result.
 *
 * @param {object[]} tasks acceptance cards (`acceptanceWaitingTasks`' answer)
 * @param {number} [now]
 */
export function acceptanceRowsFrom(tasks, now = Date.now()) {
  return (Array.isArray(tasks) ? tasks : [])
    .map(acceptanceRow)
    .map((row) => ({ ...row, stamp: feedTime(row.since, now) }));
}

/**
 * The acceptance half of the queue, ordered with the awaiting half.
 *
 * @param {object[]} tasks the queue reading (the **whole** non-terminal set,
 *   not only the cards it returns — `acceptance_ready` is the server's answer)
 * @param {number} [now]
 */
export function acceptanceRows(tasks, now = Date.now()) {
  return acceptanceRowsFrom(acceptanceWaitingTasks(tasks), now);
}

/**
 * The merged queue: waiting questions and waiting acceptances, oldest first.
 * Rows tie on `since` keep their input order (awaiting rows first), so re-reads
 * are stable.
 *
 * @param {object[]} awaitingRows
 * @param {object[]} acceptanceRows
 */
export function mergeWaitingRows(awaitingRows, acceptanceRows) {
  const row = (item) => item.since ?? "";
  return [...(Array.isArray(awaitingRows) ? awaitingRows : []), ...(Array.isArray(acceptanceRows) ? acceptanceRows : [])]
    .map((item) => ({ ...item, kind: item.kind ?? "question" }))
    .sort((a, b) => (row(a) === row(b) ? 0 : row(a) < row(b) ? -1 : 1));
}

/* --------------------------------------------- TP-0661 · the inbox desk */

/**
 * The wait ladder's two named thresholds, stated once (the card's
 * 「单一定名规则」): a wait past 12 hours reads amber, past 72 hours red. No
 * per-hour ramp — colour noise is exactly what the two named bands avoid.
 */
export const WAIT_AGE = Object.freeze({ warnHours: 12, staleHours: 72 });

/**
 * Which band a row's wait falls in, from the instant the row already carries.
 *
 * @param {string} since the row's own instant (`row.since`)
 * @param {number} [now] epoch ms — injected by the tests, never by the app
 * @returns {"fresh"|"warn"|"stale"}
 */
export function waitAgeOf(since, now = Date.now()) {
  const at = Date.parse(String(since ?? ""));
  if (!Number.isFinite(at)) return "fresh";
  const hours = (now - at) / 3_600_000;
  if (hours > WAIT_AGE.staleHours) return "stale";
  if (hours > WAIT_AGE.warnHours) return "warn";
  return "fresh";
}

/**
 * Resolve every row's project badge off the board's project list.
 *
 * A row carries only `projectId` (the wire's `project_id`); the badge's prefix
 * and name are the project's own wire fields, so the resolution happens once,
 * here, and an unknown project degrades to the id with empty faces rather than
 * inventing a name.
 *
 * @param {object[]} rows the merged queue
 * @param {{id: string, prefix?: string, name?: string}[]} projects the board's project list
 * @returns {object[]} new rows, each carrying `project: {id, prefix, name}`
 */
export function annotateProject(rows, projects) {
  const byId = new Map((Array.isArray(projects) ? projects : []).map((project) => [project.id, project]));
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const project = byId.get(row.projectId);
    return { ...row, project: { id: row.projectId ?? null, prefix: project?.prefix ?? "", name: project?.name ?? "" } };
  });
}

/**
 * The desk's owed count per project — the sidebar badge's and the rail badge's
 * one derivation. Input is the queue's own derivations (the union of
 * `waitingTasks` and `acceptanceTasks`), so a badge can never disagree with the
 * view and the pill that read the same halves.
 *
 * @param {object[]} tasks the queue's cards
 * @returns {Map<string, number>} project id → owed count (the empty key for an unprojected card)
 */
export function waitingCountsByProject(tasks) {
  const counts = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const id = task?.project_id ?? "";
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * The board pulse: one entry per project, in the board's own order, with the
 * numbers both of the desk's surfaces read — the rail's 进行/在审 band and the
 * duty board's 进行/在审/待办 band plus the next card.
 *
 * One projection, two renders: a second derivation for the duty board would be
 * a second answer to the same question, and the two would drift. 「待办」 is
 * backlog and todo as one band (the two stages the reader plans from, the same
 * merge the duty cell prints), and the next card is the project's first
 * backlog/todo card in the reading's own order — the server's weight order, so
 * the desk names the card the board would claim next.
 *
 * Projects the reading names but the board's list does not are skipped: the
 * pulse is rendered from the board's project list, and a card of an unknown
 * project still counts in the totals (`pulseTotalsOf`).
 *
 * @param {object[]} tasks the inbox reading (the board-wide non-terminal set)
 * @param {{id: string, prefix?: string, name?: string}[]} projects the board's project list
 * @returns {{project: object, running: number, review: number, todo: number, next: {identifier: string, title: string, actor: string}|null}[]}
 */
export function projectPulse(tasks, projects) {
  const reading = Array.isArray(tasks) ? tasks : [];
  return (Array.isArray(projects) ? projects : []).map((project) => {
    const cards = reading.filter((task) => task?.project_id === project.id);
    const next = cards.find((task) => task?.status === STATUS.BACKLOG || task?.status === STATUS.TODO) ?? null;
    const running = cards.filter((task) => task?.status === STATUS.IN_PROGRESS).length;
    const review = cards.filter((task) => task?.status === STATUS.IN_REVIEW).length;
    const todo = cards.filter((task) => task?.status === STATUS.BACKLOG || task?.status === STATUS.TODO).length;
    const blocked = cards.filter((task) => task?.status === STATUS.BLOCKED).length;
    const awaiting = cards.filter((task) => task?.status === AWAITING).length;
    const activeTotal = running + awaiting + review + todo + blocked;
    const pct = (n) => (activeTotal > 0 ? Math.round((n / activeTotal) * 100) : 0);

    const agentSet = new Set();
    let liveCount = 0;
    for (const card of cards) {
      if (card?.live_session === true) liveCount += 1;
      if (
        (card?.status === STATUS.IN_PROGRESS || card?.status === STATUS.IN_REVIEW || card?.status === AWAITING) &&
        kindLabel(card?.assignee?.kind) === "agent" &&
        typeof card?.assignee?.display_name === "string" &&
        card.assignee.display_name !== ""
      ) {
        agentSet.add(card.assignee.display_name);
      }
    }

    return {
      project,
      running,
      review,
      todo,
      blocked,
      awaiting,
      activeTotal,
      segments: {
        runningPct: pct(running + awaiting),
        reviewPct: pct(review),
        todoPct: pct(todo),
        blockedPct: pct(blocked),
      },
      agents: [...agentSet].sort(),
      liveCount,
      next: next
        ? { identifier: next.identifier, title: next.title ?? "", actor: next.assignee?.display_name ?? "" }
        : null,
    };
  });
}

/**
 * The board-wide totals the rail's foot prints (进行中/在审/待办/受阻). Board-
 * wide, not the pulse's sum: a card of a project the list does not name still
 * counts — the sentence says 「此刻全板」 and must not undercount.
 *
 * @param {object[]} tasks the inbox reading
 * @returns {{running: number, review: number, todo: number, blocked: number}}
 */
export function pulseTotalsOf(tasks) {
  const reading = Array.isArray(tasks) ? tasks : [];
  const by = (statuses) => reading.filter((task) => statuses.includes(task?.status)).length;
  return {
    running: by([STATUS.IN_PROGRESS]),
    review: by([STATUS.IN_REVIEW]),
    todo: by([STATUS.BACKLOG, STATUS.TODO]),
    blocked: by([STATUS.BLOCKED]),
  };
}

/**
 * Four-card global inbox desk summary strip (`WaitingView.vue`).
 *
 * Derived purely from the merged waiting queue (`rows`) and `board.inboxTasks`
 * — zero extra HTTP requests.
 *
 * @param {object[]} rows merged waiting rows with `reasonKind` and `age`
 * @param {object[]} inboxTasks board-wide non-terminal tasks
 */
export function waitingSummaryOf(rows, inboxTasks) {
  const queue = Array.isArray(rows) ? rows : [];
  const tasks = Array.isArray(inboxTasks) ? inboxTasks : [];

  let question = 0;
  let blocked = 0;
  let acceptance = 0;
  let warn = 0;
  let stale = 0;
  for (const row of queue) {
    if (row?.reasonKind === WAITING_REASON_KINDS[1]) blocked += 1;
    else if (row?.reasonKind === "acceptance") acceptance += 1;
    else question += 1;
    if (row?.age === "warn") warn += 1;
    else if (row?.age === "stale") stale += 1;
  }

  let inProgress = 0;
  let live = 0;
  const activeAgentNames = new Set();
  let inReview = 0;
  let readyForHuman = 0;
  let otherBlocked = 0;
  let stalled = 0;
  let todo = 0;
  let backlog = 0;

  for (const task of tasks) {
    const status = task?.status;
    if (task?.live_session === true) live += 1;
    if (task?.stall !== null && task?.stall !== undefined) stalled += 1;

    if (
      (status === STATUS.IN_PROGRESS || status === STATUS.IN_REVIEW || status === AWAITING) &&
      kindLabel(task?.assignee?.kind) === "agent" &&
      typeof task?.assignee?.display_name === "string" &&
      task.assignee.display_name !== ""
    ) {
      activeAgentNames.add(task.assignee.display_name);
    }

    if (status === STATUS.IN_PROGRESS) inProgress += 1;
    else if (status === STATUS.IN_REVIEW) {
      inReview += 1;
      if (isAcceptanceWaiting(task)) readyForHuman += 1;
    } else if (status === STATUS.BLOCKED) {
      if (!isBlockedDecision(task)) otherBlocked += 1;
    } else if (status === STATUS.TODO) todo += 1;
    else if (status === STATUS.BACKLOG) backlog += 1;
  }

  return {
    waiting: {
      total: queue.length,
      question,
      blocked,
      acceptance,
      warn,
      stale,
    },
    running: {
      inProgress,
      live,
      activeAgents: activeAgentNames.size,
    },
    review: {
      inReview,
      auditing: Math.max(0, inReview - readyForHuman),
      readyForHuman,
    },
    pool: {
      otherBlocked,
      stalled,
      todo,
      backlog,
    },
  };
}

/**
 * Project one active board task onto a compact watchlist row for the lower desk.
 */
function watchRowOf(task, byProject, now) {
  const proj = byProject.get(task?.project_id);
  const instant = task?.status_changed_at ?? task?.updated_at ?? "";
  return {
    id: task.id,
    identifier: task.identifier ?? "",
    display: identifierText(task.identifier ?? ""),
    title: task.title ?? "",
    status: task.status ?? STATUS.TODO,
    priority: task.priority ?? "none",
    cardKind: task.role ?? task.kind ?? TASK_KIND.TASK,
    actor: task.assignee?.display_name ?? "",
    actorKind: kindLabel(task.assignee?.kind),
    live: task.live_session === true,
    deliveryRound: Number.isInteger(task.delivery_round) && task.delivery_round > 0 ? task.delivery_round : null,
    reviewOf: task.review_target?.identifier ?? task.review_of ?? null,
    reviewRound: Number.isInteger(task.review_round) && task.review_round > 0 ? task.review_round : null,
    blockedReason: task.status === STATUS.BLOCKED ? (task.blocked_reason ?? null) : null,
    stallReason: typeof task.stall?.reason === "string" ? task.stall.reason : null,
    stallNext: typeof task.stall?.next_step === "string" ? task.stall.next_step : "",
    project: {
      id: task.project_id ?? null,
      prefix: proj?.prefix ?? "",
      name: proj?.name ?? "",
    },
    instant,
    stamp: feedTime(instant, now),
  };
}

/**
 * Always-on lower desk watchlist (`WaitingView.vue`): active work moving across
 * all projects that is NOT already sitting in the human waiting queue above.
 *
 *   * `inFlight` — `in_progress` and non-human-ready `in_review` cards (live
 *     sessions first, then most recently updated);
 *   * `holdsAndNext` — non-decision `blocked` holds first, followed by the
 *     next claimable `todo` cards in board weight order.
 *
 * @param {object[]} inboxTasks
 * @param {object[]} projects
 * @param {number} [now]
 * @param {number} [limit]
 */
export function waitingWatchlistOf(inboxTasks, projects, now = Date.now(), limit = 8) {
  const reading = Array.isArray(inboxTasks) ? inboxTasks : [];
  const byProject = new Map((Array.isArray(projects) ? projects : []).map((p) => [p.id, p]));

  const notInQueue = reading.filter(
    (task) => task && task.status !== AWAITING && !isBlockedDecision(task) && !isAcceptanceWaiting(task),
  );

  const inFlightRaw = notInQueue
    .filter((task) => task.status === STATUS.IN_PROGRESS || task.status === STATUS.IN_REVIEW)
    .sort((a, b) => {
      if ((a.live_session === true) !== (b.live_session === true)) return a.live_session === true ? -1 : 1;
      const ta = a.updated_at ?? a.status_changed_at ?? "";
      const tb = b.updated_at ?? b.status_changed_at ?? "";
      return ta === tb ? 0 : ta > tb ? -1 : 1;
    });

  const nonDecisionBlocked = notInQueue.filter((task) => task.status === STATUS.BLOCKED);
  const readyTodo = notInQueue.filter((task) => task.status === STATUS.TODO);
  const holdsAndNextRaw = [...nonDecisionBlocked, ...readyTodo];

  return {
    inFlight: inFlightRaw.slice(0, limit).map((task) => watchRowOf(task, byProject, now)),
    inFlightTotal: inFlightRaw.length,
    holdsAndNext: holdsAndNextRaw.slice(0, limit).map((task) => watchRowOf(task, byProject, now)),
    holdsAndNextTotal: holdsAndNextRaw.length,
  };
}
