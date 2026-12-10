/**
 * The **one** owner of the applied-rejection record's shape.
 *
 * Every applied rework rejection posts exactly one `change` comment on the
 * original card whose first line is
 * `VERDICT: REJECT (review <ref>, round <round>).` — the executor composes it
 * here, and the rework breaker counts those rows back out of the comments
 * table (`comments.countAppliedRejections`). One timeline serves both: the
 * comment is what a human reads, and its row count is what the guard reads, so
 * the two can never disagree about what happened.
 *
 * The shape has been byte-stable since the loop moved into `taskctl`
 * (2026-10-27) and predates the row counter it replaces as the guard's source
 * (`meta.review_rejects`, 2026-11-07): the record is the older, more complete
 * trail. The counter keeps being written as the migration mirror; the guard
 * reads these rows (TP-0597).
 *
 * An evolution's rejection posts the same line but is a **replan**, never a
 * rework (ADR 0027): the budget never reads an evolution card, so the line's
 * meaning is partitioned by the card's own kind, not by a second shape.
 *
 * Pure: no `node:` specifiers, no clock, no I/O.
 */

/** What a guard counts: the record line's stable head, annotation included. */
export const REJECT_RECORD_PREFIX = "VERDICT: REJECT (review ";

/**
 * The first line of an applied-rejection record comment.
 *
 * @param {{reviewRef: string, round: number|string}} input
 * @returns {string}
 */
export function formatRejectRecordLine({ reviewRef, round }) {
  return `VERDICT: REJECT (review ${reviewRef}, round ${round}).`;
}
