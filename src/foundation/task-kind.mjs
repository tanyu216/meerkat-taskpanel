/**
 * The one foundation reading of "this card is a container, not a unit of work".
 *
 * A container (`epic` or `evolution`) aggregates other cards: it is never
 * claimed and never pulses, and its container auto-start enters `in_progress`
 * with no holder on purpose (`src/core/README.md` § the container state).
 * Anything that watches *workers* — a heartbeat, a claim, an assignee, a
 * question lane — must therefore skip it, or it reports the board's designed
 * state as a defect on every pass.
 *
 * ADR 0027 makes `evolution` the second container kind. The foundation cannot
 * import `core` (`domain/enums.mjs#isContainerKind` is the domain-side twin), so
 * the two literal names live here once rather than being re-spelled at each
 * foundation call site. `isUnownedContainer` in `src/core/domain/claim.mjs`
 * keeps its own, narrower meaning (the unowned auto-start state, on camelCase
 * core DTOs) and is not replaced by this.
 */

import { TASK_KIND } from "./board-vocabulary.mjs";

export const CONTAINER_KINDS = Object.freeze([TASK_KIND.EPIC, TASK_KIND.EVOLUTION]);

/**
 * @param {{kind?: unknown}|null|undefined} task a wire card or a core DTO
 * @returns {boolean} true when the card is a container
 */
export function isContainer(task) {
  return CONTAINER_KINDS.includes(task?.kind);
}
