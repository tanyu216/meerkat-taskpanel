/**
 * B07 · a card's subtask progress.
 *
 * A card that has child cards states how far its subtasks got, in the same
 * `done / total` shape the evolution drawer uses for its criteria. The cards
 * read the server's batched `subtask_*` counts (the board pages by status, so
 * the loaded reading may not hold every child); this projection is the pure
 * fallback for a row that carries only its direct children.
 *
 * **Direct children only.** A child that itself has children rolls up its own
 * meter; summing the whole tree here would count a grandchild twice and make
 * the parent's number disagree with the list the drawer shows it under.
 *
 * **Canceled children stay in the denominator.** A canceled subtask is part of
 * the plan that will not be delivered; dropping it would let abandonment read
 * as progress. Only `done` counts in the numerator.
 */

import { STATUS } from "./board-enums.js";

/**
 * @param {object[]|null|undefined} children the card's direct children
 * @returns {{done: number, total: number}}
 */
export function subtaskProgressOf(children) {
  const rows = Array.isArray(children) ? children : [];
  return {
    done: rows.filter((row) => row?.status === STATUS.DONE).length,
    total: rows.length,
  };
}
