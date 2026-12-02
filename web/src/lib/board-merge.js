/**
 * Append the rows a page read returned to the rows already on screen.
 *
 *
 * The board grows one column page at a time (`loadMoreColumn`) and the list
 * grows one page at a time; a live event can also replace or insert a row
 * between reads, so a page may carry a card the display already holds. The
 * reader is looking at the existing order, so the rule is:
 *
 *   - the existing order is the display's order and is never re-sorted;
 *   - duplicates are dropped by `id` (the wire's identity), first occurrence wins;
 *   - only rows the display does not carry are appended, in page order.
 *
 * Pure and Vue-free, so the ordering rule can be tested without a browser.
 *
 * @template {{id: string}} T
 * @param {T[]} [page] the rows already on screen
 * @param {T[]} [supplement] the page's rows
 * @returns {T[]} a new array
 */
export function mergeById(page = [], supplement = []) {
  const merged = [];
  const seen = new Set();
  for (const item of [...(page ?? []), ...(supplement ?? [])]) {
    if (item === null || item === undefined) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}
