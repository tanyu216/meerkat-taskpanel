/**
 * The epic card's Web projection (TP-0339).
 *
 * An epic is a container: its subtasks are the cards whose `parent_id` names it
 * in the loaded board reading. The card states "N subtasks · M done" with a
 * progress meter, derived here rather than fetched — the same shape the
 * evolution card's increment already uses (`lib/evolution.js`), and for the same
 * reason: the list read already carries `parent_id` on every card, so a count is
 * a filter, not a request.
 *
 * **One level.** Only a container kind may be a parent (`src/core/domain/
 * relation.mjs`), so the epic's direct children are its whole subtree's first
 * level; a grandchild names its own parent and is not counted here.
 *
 * **What the board reading cannot prove.** The board loads one page plus the
 * non-terminal cards (`web/src/stores/board.js`), so a terminal child that fell
 * off that page is not counted. This is the same bound the evolution card's
 * increment carries; closing it would need a server-side count, which TP-0339
 * deliberately does not add.
 *
 * Pure: no Vue, no DOM, no clock.
 */

import { STATUS } from "./board-enums.js";

/**
 * The epic's subtask progress: how many direct children it has and how many are
 * finished.
 *
 * `done` is the epic's closing vocabulary — `done` **or** `canceled`, the pair
 * `src/core/commands/rollup.mjs` counts when it closes a container. A canceled
 * subtask is as finished as it will ever be, so counting only `done` would leave
 * a closed epic's meter short of its own total.
 *
 * @param {{id?: string}|null|undefined} task the epic card
 * @param {object[]|null|undefined} tasks the loaded board reading
 * @returns {{total: number, done: number}}
 */
export function epicProgressOf(task, tasks) {
  const id = task?.id;
  if (id === undefined) return { total: 0, done: 0 };

  let total = 0;
  let done = 0;
  for (const other of Array.isArray(tasks) ? tasks : []) {
    if (other === null || typeof other !== "object") continue;
    // A card never belongs to itself, even if a malformed row says so.
    if (other.id === id) continue;
    if (other.parent_id !== id) continue;
    total += 1;
    if (other.status === STATUS.DONE || other.status === STATUS.CANCELED) done += 1;
  }
  return { total, done };
}
