/**
 * The `/api/v1/tasks` query built from the board's filters.
 *
 * One builder for the board's per-status pages and the list's paged read, so a
 * filter cannot mean two things on the two surfaces. Pure: no Vue, no fetch.
 *
 * `awaiting` is an overlay of `in_progress`, not an eighth column: a selection
 * containing `in_progress` also asks the server for `awaiting`, exactly as
 * `stageOf()` buckets the two client-side.
 */

import { AWAITING, HUMAN_KIND, STATUS } from "./board-enums.js";

/**
 * The statuses the server must receive for a selection of board stages.
 *
 * @param {readonly string[]} [statuses]
 * @returns {string[]}
 */
export function serverStatuses(statuses = []) {
  if (statuses.length === 0) return [];
  return statuses.includes(STATUS.IN_PROGRESS) && !statuses.includes(AWAITING)
    ? [...statuses, AWAITING]
    : [...statuses];
}

/**
 * Build the filter half of `/api/v1/tasks` (no project, limit or offset).
 *
 * One spelling per condition: `me` resolves to the local human's name, the two
 * categorical values go to `assignee_kind`, and any other value is a given name
 * sent to `assignee`. `all` is omitted rather than special-cased; `priority`
 * `none` is the priority control's display band and cannot match a stored row,
 * so it is omitted here and short-circuited by the caller.
 *
 * @param {{statuses?: readonly string[], search?: string, priority?: string, label?: string, kind?: string, assignee?: string, me?: string}} [input]
 * @returns {Record<string, string|string[]>}
 */
export function taskQuery({
  statuses = [],
  search = "",
  priority = "all",
  label = "all",
  kind = "all",
  assignee = "all",
  me = "",
} = {}) {
  const query = { include_archived: 0 };

  const q = String(search ?? "").trim();
  if (q !== "") query.q = q;
  if (priority !== "all" && priority !== "none") query.priority = priority;
  if (label !== "all") query.label = label;

  const sent = serverStatuses(statuses);
  if (sent.length > 0) query.status = sent;

  if (kind !== "all") query.kind = kind;

  if (assignee === "me") query.assignee = me;
  else if (assignee === HUMAN_KIND || assignee === "agent") query.assignee_kind = assignee;
  else if (assignee !== "all") query.assignee = assignee;

  return query;
}
