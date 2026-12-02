/**
 * The epic card's Web projection (TP-0339).
 *
 * An epic is a container: its subtasks are the cards whose `parent_id` names it.
 * The card states "N subtasks · M done" with a progress meter. The summary and
 * item wires now carry the server's batched `subtask_*` counts, so the card and
 * drawer read those; this projection is the fallback for a row without them (a
 * test fixture, an older server).
 *
 * **One level.** Only a container kind may be a parent (`src/core/domain/
 * relation.mjs`), so the epic's direct children are its whole subtree's first
 * level; a grandchild names its own parent and is not counted here.
 *
 * **The fallback's bound.** With only the loaded reading, a child in a column
 * whose page has not been read is not counted; the server counts close that
 * gap for every surface that carries them.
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
