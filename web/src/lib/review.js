/**
 * The Acceptance tab's **review rounds** projection (ADR 0014).
 *
 * A review card stores its identity in `review_of_id` / `review_round`, and
 * since ADR 0014 it also carries `kind='review'`. The drawer's Acceptance panel
 * answers "what has audited this card, and how did each round end?" — so it
 * needs the review cards *of* the open card, oldest round first.
 *
 * Derived from the whole board reading (`board.tasks`), never a second request:
 * `loadTasks` keeps reviews in the list even while the board and list hide
 * them, precisely so the waiting queue, the roster and this panel can read them.
 *
 * The marker is the identity. A row matches when its internal `review_of_id`
 * names the open card, or — the documented legacy fallback — when its wire
 * `review_of` identifier does. `kind` is deliberately not the predicate: an
 * unresolvable legacy mirror stays `kind='task'` and must still appear.
 *
 * Pure: no Vue, no DOM, no clock.
 */

import { TASK_KIND } from "./board-enums.js";

/**
 * A review card's round number, or `null` when the wire carries none.
 * @param {object} task
 * @returns {number|null}
 */
function roundOf(task) {
  return Number.isInteger(task?.review_round) ? task.review_round : null;
}

/**
 * The card this review audits — the card line's and the drawer's "Reviews
 * <ref> · Round <n>" projection (TP-0339).
 *
 * `review_of_id` is the authority: when the loaded reading holds the row, the
 * line carries its identifier, title and live status. A review whose target is
 * off the page falls back to the `review_of` mirror, which still names the
 * card but can prove nothing else — title and status stay empty rather than
 * guessing. When neither marker resolves, there is no target: the line is not
 * rendered at all, and the internal `td_…` id never reaches a person.
 *
 * `kind` is deliberately not the predicate, as in `reviewRoundsFor`: an
 * unresolvable legacy mirror stays `kind='task'` and still shows its reference.
 *
 * @param {object|null|undefined} task the review card
 * @param {object[]|null|undefined} tasks the whole board reading
 * @returns {{id: string, identifier: string, title: string, status: string,
 *   round: number|null}|null}
 */
export function reviewTargetOf(task, tasks) {
  if (task === null || typeof task !== "object") return null;
  const taskId = typeof task.id === "string" ? task.id : undefined;
  const taskRef = typeof task.identifier === "string" ? task.identifier : undefined;

  const mirror = typeof task.review_of === "string" && task.review_of !== "" ? task.review_of : null;
  const markedId = typeof task.review_of_id === "string" && task.review_of_id !== "" ? task.review_of_id : null;
  if (mirror === null && markedId === null) return null;
  // A card never audits itself, even if a malformed row says so.
  if (markedId !== null && markedId === taskId) return null;
  if (mirror !== null && mirror === taskRef) return null;

  const rows = (Array.isArray(tasks) ? tasks : []).filter(
    (other) => other !== null && typeof other === "object" && other.id !== taskId,
  );

  const row =
    (markedId === null ? null : rows.find((other) => other.id === markedId)) ??
    (mirror === null ? null : rows.find((other) => other.identifier === mirror)) ??
    null;

  if (row !== null) {
    return {
      id: String(row.id ?? ""),
      identifier: String(row.identifier ?? mirror ?? ""),
      title: typeof row.title === "string" ? row.title : "",
      status: typeof row.status === "string" ? row.status : "",
      round: roundOf(task),
    };
  }
  // The mirror is the last honest half: a reference, with nothing behind it.
  if (mirror !== null) {
    return { id: "", identifier: mirror, title: "", status: "", round: roundOf(task) };
  }
  return null;
}

/**
 * Every card that reviews `task`, oldest round first.
 *
 * @param {{id?: string, identifier?: string}|null|undefined} task the open card
 * @param {object[]|null|undefined} tasks the whole board reading
 * @returns {{id: string, identifier: string, round: number|null, status: string,
 *   role: string, title: string, assignee: string}[]}
 */
export function reviewRoundsFor(task, tasks) {
  const id = task?.id;
  const identifier = task?.identifier;
  if (id === undefined && identifier === undefined) return [];

  const rows = (Array.isArray(tasks) ? tasks : [])
    .filter((other) => {
      if (other === null || typeof other !== "object") return false;
      // A card never reviews itself, even if a malformed row says so.
      if (other.id === id) return false;
      if (id !== undefined && other.review_of_id === id) return true;
      return identifier !== undefined && other.review_of === identifier;
    })
    .map((other) => ({
      id: other.id,
      identifier: other.identifier ?? "",
      round: roundOf(other),
      status: typeof other.status === "string" ? other.status : "",
      role: other.role ?? (other.kind === TASK_KIND.REVIEW ? TASK_KIND.REVIEW : TASK_KIND.TASK),
      title: other.title ?? "",
      assignee: other.assignee?.display_name ?? "",
    }));

  // A null round sorts before any numbered round; two rows of the same round
  // keep the board's own order, so a re-read never reshuffles the panel.
  return rows.sort((a, b) => (a.round ?? 0) - (b.round ?? 0));
}

/**
 * The review card that audits the card's **current delivery round**, or `null`.
 *
 * This is the Web's reading of the server's `currentRoundReviews`
 * (`src/core/commands/acceptance.mjs`): a review matches when its
 * `review_round` is the card's `delivery_round`, and a legacy row with no
 * round matches every round. When both a named and a legacy review match, the
 * named one wins (it says which round it audits); the last match in the panel's
 * own order is the one the round settled on.
 *
 * `reviews` is the card's own review reading — the store fetches it with
 * `GET /tasks?review_of=<ref>` — not the whole board page: a review card may
 * be older than the board's working set, and this answer must not depend on
 * that cap. The marker rule is still `reviewRoundsFor`'s, so the panel and this
 * reader can never disagree about which cards are reviews.
 *
 * @param {{id?: string, identifier?: string, delivery_round?: unknown}|null|undefined} task
 * @param {object[]|null|undefined} reviews the card's review rows
 * @returns {{id: string, identifier: string, round: number|null, status: string,
 *   role: string, title: string, assignee: string}|null}
 */
export function currentReviewRoundOf(task, reviews) {
  const round = Number(task?.delivery_round);
  const rows = reviewRoundsFor(task, reviews);
  const named = rows.filter((row) => row.round !== null && Number.isInteger(round) && row.round === round);
  if (named.length > 0) return named[named.length - 1];
  const legacy = rows.filter((row) => row.round === null);
  return legacy.length === 0 ? null : legacy[legacy.length - 1];
}
