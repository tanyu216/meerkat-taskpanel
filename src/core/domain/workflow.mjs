/**
 * The board's workflow decisions — the *decision* half of a workflow pass.
 *
 * Everything after a delivery — accepting it, rejecting it, rolling a container
 * up, splitting one — used to be the loop's private policy. It is the board's
 * decision now: this module reads a snapshot and decides three things, with
 * **no I/O of its own**:
 *
 *   * **reconcile** — which container verdicts deserve a notification;
 *   * **outcomes** — what a review card's verdict means for the card it audits;
 *   * **dispatch** — which `in_review` cards still need an independent reviewer.
 *
 * Three rules shape every decision here:
 *
 *   * **The board is the only source of truth.** Container start/close stays in
 *     `src/core/commands/rollup.mjs`; this module never re-derives a close
 *     predicate, it only classifies what `issue reconcile` reported.
 *   * **The reviewer reports; the loop moves.** A review card is a card of its
 *     own kind (`kind='review'`, identified by the `review_of` marker,
 *     `meta.flow=B`) whose only job is to carry a `VERDICT:` report. Its owner
 *     never moves the original; the loop closes the review card it dispatched.
 *   * **Fail-safe, never half-applied.** An unreadable verdict, a stale round or
 *     an original that cannot be seen produce an **alert and no action** — a
 *     review card left in `in_review` is recoverable on the next tick; a card
 *     closed on a guess is not.
 *
 * Pure: no `node:` imports, no clock (`now` is always an input), no board. The
 * board's use-case (`commands/workflow.mjs`) assembles the snapshot from SQLite
 * and exposes the plan through `issue reconcile --workflow`; the loop performs
 * the review writes the plan describes.
 */

import {
  ACCEPTANCE_TRUNCATION_MARKER,
  DEFAULT_REVIEW_AGING_MS,
  DEFAULT_REWORK_MAX_ROUNDS,
  DEFAULT_WORKFLOW_MAX_ACTIONS,
  LOOP_ACCEPTOR,
  LOOP_AUTO_ACCEPTOR,
} from "../../foundation/constants.mjs";
import { reviewIdentityIndex, reviewIdentityOf } from "../../foundation/review-identity.mjs";
import { normalizeCardAcceptance } from "./acceptance-mode.mjs";
import { acceptanceKey, coverageOf, rollupGapOf, unsupportedClaimsOf } from "./acceptance.mjs";
import { evidenceFromJson, evidenceHasCommand } from "./report.mjs";

// The two workflow defaults are shared with the loop's config resolver, so they
// live in `foundation/constants.mjs` — one number, both sides. Re-exported here
// because this module's public surface has always named them.
export { DEFAULT_REVIEW_AGING_MS, DEFAULT_WORKFLOW_MAX_ACTIONS };

/**
 * The card's acceptance mode — the **only** input to dispatch/auto-accept.
 *
 * The create resolver stores a concrete `off | auto | human`. An unreadable
 * card falls back to `auto` (the column default): review is the safe guess.
 *
 * @param {object} task a wire task
 * @returns {"off"|"auto"|"human"}
 */
export function acceptanceModeOf(task) {
  return normalizeCardAcceptance(task?.acceptance_mode ?? task?.acceptanceMode) ?? "auto";
}

/** How long a childless epic may exist before `empty_epic` is worth a notice. */
export const EMPTY_EPIC_GRACE_MS = 30 * 60_000;

/** The `meta.flow` a worker card runs (and the only flow reviewed here). */
export const WORK_FLOW = "A";

/** The `meta.accepted_by` markers an automated acceptance writes. */
export { LOOP_ACCEPTOR, LOOP_AUTO_ACCEPTOR };

/** The most evidence a verdict's findings may carry into a comment. */
export const FINDINGS_MAX_CHARS = 4_000;

/**
 * How many times the loop re-dispatches a reviewer for a verdict it cannot
 * apply (unreadable, or an APPROVE that does not cover its baseline). After
 * this bound the card is left for a human rather than looping a broken reviewer.
 */
export const DEFAULT_REVIEW_REOPEN_MAX = 2;

/** Statuses a card never leaves. */
const TERMINAL_STATUSES = new Set(["done", "canceled"]);

/** Quote a list of acceptance texts for a human-facing line. */
function quoteItems(items) {
  return items.map((text) => JSON.stringify(text)).join(", ");
}

/**
 * The sentence(s) naming what an unappliable verdict left out.
 *
 * Shared by the reviewer's re-dispatch note and the human's hold question, so
 * the two surfaces cannot say different things about the same gap.
 *
 * @param {{missing?: string[], blocking?: string[], unsupported?: string[],
 *   missingChildren?: string[], unexpectedChildren?: string[], duplicates?: string[],
 *   statusMismatches?: object[], uncitedChildren?: {ref: string, reason: string}[],
 *   reason?: string}} [detail]
 * @returns {string[]}
 */
function gapLines({
  missing = [],
  blocking = [],
  unsupported = [],
  missingChildren = [],
  unexpectedChildren = [],
  duplicates = [],
  statusMismatches = [],
  uncitedChildren = [],
  reason = "",
} = {}) {
  const lines = [];
  if (missing.length > 0) {
    lines.push(`Acceptance items the report does not cover: ${quoteItems(missing)}.`);
  }
  if (blocking.length > 0) {
    lines.push(`Acceptance items the report does not mark met: ${quoteItems(blocking)}.`);
  }
  if (unsupported.length > 0) {
    lines.push(`Acceptance items whose "met" cites no evidence anchor: ${quoteItems(unsupported)}.`);
  }
  if (missingChildren.length > 0) {
    lines.push(
      reason === "rollup_unverified"
        ? `The epic has no current-round rollup report; it must list every child: ${quoteItems(missingChildren)}.`
        : `Children the rollup does not list: ${quoteItems(missingChildren)}.`,
    );
  } else if (reason === "rollup_unverified") {
    lines.push("The epic has no current-round rollup report; write one that lists every child.");
  }
  if (unexpectedChildren.length > 0) {
    lines.push(`Rollup entries naming no live child: ${quoteItems(unexpectedChildren)}.`);
  }
  if (statusMismatches.length > 0) {
    lines.push(
      `Children whose rollup verdict does not match their status: ${quoteItems(
        statusMismatches.map(
          (mismatch) =>
            `${mismatch.ref} (${mismatch.childStatus}, rollup says ${mismatch.verdict ?? "nothing"}, expected ${mismatch.expected})`,
        ),
      )}.`,
    );
  }
  if (uncitedChildren.length > 0) {
    lines.push(
      `Children whose rollup entry cites no resolving anchor: ${quoteItems(
        uncitedChildren.map(
          (uncited) => `${uncited.ref} (${uncited.reason === "dangling_anchor" ? "dangling anchor" : "no anchor"})`,
        ),
      )}.`,
    );
  }
  if (duplicates.length > 0) {
    lines.push(`Rollup entries that name the same child more than once: ${quoteItems(duplicates)}.`);
  }
  if (reason === "no_command_evidence") {
    lines.push("The report's evidence cites no command; run at least one command and cite it.");
  }
  return lines;
}

/** Drop empty lists, so an action or alert carries only a real gap. */
function detailOf(fields) {
  return Object.fromEntries(
    Object.entries(fields).filter(([, items]) => Array.isArray(items) && items.length > 0),
  );
}

/**
 * The note a re-dispatched review card carries: the failure code, which attempt
 * this is, and the specific items the verdict left out. It is posted on the
 * review card, whose exported brief (`card.md`) renders the comment, so the
 * reviewer's brief names the gap too.
 */
function reopenNoteFor({ reason, retry, retryMax, detail = {} }) {
  const bound = Number.isFinite(retryMax) ? ` of ${retryMax}` : "";
  return [
    `Verdict could not be applied (${reason}); re-dispatching for review attempt ${retry}${bound}.`,
    ...gapLines({ ...detail, reason }),
  ].join("\n");
}

/**
 * The question a hold asks the human.
 *
 * It names the cycle and the evidence, and it says what clears it. The loop
 * posts it as a `question` comment in the same transaction as the move.
 */
function holdQuestionFor({ ref, code, round, base, rejects = null, gap = {} }) {
  const rounds = `round ${round}`;
  if (code === "review_reopen_exhausted") {
    const lines = gapLines(gap);
    return [
      `${ref} has been re-dispatched for review more times than the loop allows (${rounds}).`,
      "",
      "The verdict cannot be applied, so another automatic review would produce the same result.",
      ...(lines.length === 0 ? [] : ["", ...lines]),
      "",
      "Decide: repair the review setup, accept the card as it stands, or cancel it — then move",
      "this card back to `todo` (or `in_progress`). The loop will not dispatch it again by itself.",
    ].join("\n");
  }
  const detail = Number.isInteger(rejects)
    ? `${rejects} review rejections recorded (epoch base ${base})`
    : `started from round ${base}`;
  return [
    `${ref} has come back for rework more times than the loop allows (held at ${rounds}, ${detail}).`,
    "",
    "The last reviews still rejected the delivery, so another automatic round would repeat",
    "the same cycle. Decide: narrow the acceptance baseline, take the work as it stands, or",
    "cancel the card — then move it back to `todo` (or `in_progress`). The loop will not",
    "dispatch it again by itself.",
  ].join("\n");
}

/**
 * The review-rejection budget: the applied rejection count, the epoch base and
 * the bound.
 *
 * The counter is written only by the reject paths. A landing conflict, an
 * acceptance refusal, a review re-dispatch and the hold itself never increment
 * it, so those rounds cannot consume the budget. `loop_hold_retry_base` carries
 * the reject count **at the last hold** for `rework_cap` — writing it at the hold
 * is what makes a human release a fresh epoch of the same size (for
 * `review_reopen_exhausted` the key carries the retry count). A legacy hold
 * written before the counter existed has no `review_rejects`; its base is a
 * *round* and must not be read as a reject count.
 *
 * @param {object|null|undefined} task
 * @param {object} [config]
 * @returns {{rejects: number, base: number, max: number, releasedByHuman: boolean}}
 */
export function reviewRejectEpoch(task, config = {}) {
  const meta = task?.meta ?? {};
  const count = intOrNull(meta.review_rejects);
  const rejects = count ?? 0;
  // `loop_hold_retry_base` is a retry count for `review_reopen_exhausted`; only a
  // `rework_cap` hold wrote it as a reject-count epoch.
  const epochHold = String(meta.loop_hold_code ?? "") === "rework_cap";
  const rawBase = count === null || !epochHold ? 0 : (intOrNull(meta.loop_hold_retry_base) ?? 0);
  const heldAt = Date.parse(String(meta.loop_hold_at ?? ""));
  const changedAt = Date.parse(String(task?.status_changed_at ?? ""));
  const releasedByHuman =
    Number.isFinite(heldAt) && Number.isFinite(changedAt) && changedAt > heldAt;
  // The base is the count recorded at the last hold. After a human release it
  // stays there, so the next hold lands a full bound later — a fresh epoch, not
  // an unbounded one.
  const base = rawBase;
  const max =
    Number.isFinite(config.reworkMaxRounds) && config.reworkMaxRounds > 0
      ? config.reworkMaxRounds
      : DEFAULT_REWORK_MAX_ROUNDS;
  return { rejects, base, max, releasedByHuman };
}

/**
 * The loop breakers: a card that keeps coming back is parked, not re-reviewed.
 *
 * The board owns the decision because the counters (`delivery_round`,
 * `meta.review_retry`) are board fields; the loop executes the hold. Only
 * `todo` and `in_review` cards are held — an `in_progress` card belongs to a
 * live worker, and yanking it would race that turn. `blocked` is the only
 * status reachable from every active state (`awaiting` is `in_progress`-only),
 * and it is already covered by the SLA's `blocked_clarification` row.
 *
 * Idempotent by construction: `meta.loop_hold_round` is the round the card was
 * held at, so it also suppresses a second hold at the same round. A human who
 * moves the card back runs a fresh epoch of the same bound, never an unbounded
 * one.
 *
 * @param {{tasks?: object[], config?: object, boardTruncated?: boolean}} [input]
 * @returns {{actions: object[]}}
 */
export function planLoopBreakers(input = {}) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  if (input.boardTruncated === true) return { actions: [] };
  const nowIso =
    typeof input.now === "string" && input.now !== "" ? input.now : new Date().toISOString();
  const config = input.config ?? {};
  const byId = reviewIdentityIndex(tasks);

  const openReview = new Map();
  for (const task of tasks) {
    if (!isReviewCard(task, byId)) continue;
    if (TERMINAL_STATUSES.has(task.status)) continue;
    const original = reviewIdentityOf(task).originalRef;
    if (typeof original !== "string" || original === "") continue;
    openReview.set(original, {
      ref: task.identifier ?? null,
      status: task.status ?? null,
    });
  }

  const actions = [];
  for (const task of tasks) {
    if (isReviewCard(task, byId)) continue;
    if (TERMINAL_STATUSES.has(task.status)) continue;
    if (task.status !== "todo" && task.status !== "in_review") continue;
    const ref = String(task.identifier ?? "");
    if (ref === "") continue;
    const meta = task.meta ?? {};
    const round = intOrNull(task.delivery_round) ?? 0;
    // A marker at this exact round means the card was already held here. The
    // card still being `todo`/`in_review` is either the crash window between the
    // meta write and the move (retry only the move) or a **human release**.
    // `status_changed_at` after `loop_hold_at` distinguishes them: a move the
    // human made is newer than the hold, and must not be undone by re-parking.
    const { rejects, base, max, releasedByHuman } = reviewRejectEpoch(task, config);
    const alreadyHeld =
      typeof meta.loop_hold_code === "string" &&
      meta.loop_hold_code !== "" &&
      String(meta.loop_hold_round ?? "") === String(round) &&
      !releasedByHuman;
    if (!alreadyHeld) {
      // A hold is never *initiated* on a delivered round: the review must run
      // first. The same-tick hold after a rejection is planned by
      // planReviewOutcomes; this branch is its crash fallback.
      if (task.status !== "todo") continue;
      if (rejects - base < max) continue;
    }
    const review = openReview.get(ref) ?? null;
    const code = alreadyHeld ? String(meta.loop_hold_code) : "rework_cap";
    // A new hold records the count it parks at; a crash re-emit keeps the stored
    // base (the marker itself is not rewritten on a `held` retry).
    const holdBase = alreadyHeld ? base : rejects;
    actions.push({
      type: "hold_card",
      original_ref: ref,
      review_ref: review?.ref ?? null,
      review_status: review?.status ?? null,
      round,
      code,
      e_code: "E2",
      blocked_reason: "decision",
      held: alreadyHeld,
      close_review: review !== null,
      marker: {
        loop_hold_code: code,
        loop_hold_round: String(round),
        loop_hold_retry_base: String(holdBase),
        loop_hold_e_code: "E2",
        loop_hold_at: nowIso,
      },
      question: holdQuestionFor({ ref, code, round, base: holdBase, rejects }),
    });
  }
  return { actions };
}

/** Reconcile reasons that are normal, in-flight states rather than findings. */
const QUIET_RECONCILE_REASONS = new Set([
  "children_unfinished",
  "no_child_started",
  "awaiting_acceptance",
]);

// ---------------------------------------------------------------------------
// Small readers — one definition each, because the wire and `meta` disagree
// ---------------------------------------------------------------------------

function nonEmpty(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function intOrNull(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number.parseInt(value, 10);
  return null;
}

function instant(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value === "") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/**
 * The flow a card runs, as the loop's readable marker. An absent `meta.flow` is
 * `A` — the fail-safe direction, because treating an unknown card as flow B
 * would exempt it from review.
 *
 * **Display/back-compat only.** The structural review marker is the policy
 * predicate (`isReviewCard`); a card must not become exempt from dispatch or
 * auto-accept because someone wrote `flow=B` into its patchable `meta`.
 *
 * @param {object} task a wire task
 * @returns {string}
 */
export function flowOf(task) {
  const flow = nonEmpty(task?.meta?.flow);
  return flow === null ? WORK_FLOW : flow.toUpperCase();
}

/**
 * Is this a review card?
 *
 * One reader for every layer (`foundation/review-identity.mjs`): the structural
 * marker (`review_of_id`, 0025) first, the `meta.review_of` mirror only as a
 * legacy fallback. A label is a discovery aid, never the predicate (a human may
 * label anything).
 *
 * @param {object} task a wire task
 * @param {Map<string,string>|Record<string,string>|null} [byId] `id → identifier`
 * @returns {boolean}
 */
export function isReviewCard(task, byId = null) {
  return reviewIdentityOf(task, { byId }).isReview;
}

/** The card a review card audits, or `null`. */
export function reviewOf(task, byId = null) {
  return reviewIdentityOf(task, { byId }).originalRef;
}

/**
 * The delivery round a card is on. Absent/unreadable is `0`, which is what a
 * card that has never been delivered reports — deterministic, never `NaN`.
 *
 * @param {object} task a wire task
 * @returns {number}
 */
export function roundOf(task) {
  return intOrNull(task?.delivery_round) ?? 0;
}

/**
 * The round a review card audits, or `null` for a card written before the field
 * existed. `null` suppresses every round (the conservative reading) — see
 * `planReviewDispatch` and `sla-patrol.mjs#acceptanceDetection`.
 *
 * @param {object} task a wire task
 * @returns {number|null}
 */
export function reviewRoundOf(task) {
  // The reader owns the column-first / meta-fallback precedence (0025).
  return reviewIdentityOf(task).auditedRound;
}

/** The idempotency key for one review card: one per original per round. */
export function reviewIdemKey(ref, round) {
  return `loop-review|${ref}|r${round}`;
}

/** The idempotency key for one rework card: one per original per round. */
export function reworkIdemKey(ref, round) {
  return `loop-rework|${ref}|r${round}`;
}

/**
 * Whether `reviewer` is one of the people/agents who produced the card — the
 * self-review guard. The board has no per-agent ACL, so this is the one place
 * the separation can be checked at all.
 *
 * @param {object} original the card under review
 * @param {string} reviewer
 * @returns {boolean}
 */
export function isSelfReview(original, reviewer) {
  const who = String(reviewer ?? "").trim().toLowerCase();
  if (who === "") return false;
  const candidates = [
    original?.assignee_id,
    original?.assignee?.id,
    original?.assignee?.display_name,
    original?.claimed_by,
    original?.claimed_by_actor?.id,
    original?.claimed_by_actor?.display_name,
  ];
  return candidates.some((value) => typeof value === "string" && value.trim().toLowerCase() === who);
}

// ---------------------------------------------------------------------------
// The verdict protocol
// ---------------------------------------------------------------------------

/** The first line of the report that states the verdict. */
const VERDICT_LINE = /^VERDICT\s*:\s*(APPROVE|REJECT)\b/i;

/**
 * Read a review card's verdict from its reports.
 *
 * The review card delivers a normal report; its `conclusion`'s **first line**
 * must be `VERDICT: APPROVE` or `VERDICT: REJECT`. Everything after that line,
 * plus the report's `leftovers`, is carried into the rework comment — the
 * reviewer writes its findings once, where the worker will read them.
 *
 * @param {object[]} reports reports for the review card, round-ascending
 * @param {number|null} round the round the review card's report is stamped with
 *   (its own `delivery_round`), not the round it audits; `null` reads the latest
 * @returns {{ok: true, verdict: "APPROVE"|"REJECT", findings: string, findingsFull: string, report: object}
 *   | {ok: false, reason: "no_report"|"no_verdict"}}
 */
export function parseReviewVerdict(reports, round) {
  const list = (Array.isArray(reports) ? reports : []).filter(
    (report) => report !== null && typeof report === "object",
  );
  const matching = round === null
    ? list
    : list.filter((report) => intOrNull(report.round) === round);
  if (matching.length === 0) return { ok: false, reason: "no_report" };

  // The last report wins: a reviewer that delivered twice has said something new.
  const report = matching[matching.length - 1];
  const conclusion = String(report.conclusion ?? "");
  const lines = conclusion.split("\n");
  const first = lines[0].trim();
  const match = VERDICT_LINE.exec(first);
  if (match === null) return { ok: false, reason: "no_verdict" };

  // `findings` is the human-facing bound (the rework comment). `findingsFull`
  // is what the must-fix parser reads: cutting a numbered line at the display
  // bound would freeze a fragment as an acceptance criterion with no marker.
  // The per-item bound (`mustFixItems`) keeps the frozen list small.
  const findingsFull = [lines.slice(1).join("\n").trim(), String(report.leftovers ?? "").trim()]
    .filter((part) => part !== "")
    .join("\n\n");
  return {
    ok: true,
    verdict: match[1].toUpperCase(),
    findings: boundedFindings(findingsFull),
    findingsFull,
    report,
  };
}

/** The readable name/id of a report's author, or `null`. */
function reportAuthor(report) {
  return nonEmpty(report?.author?.display_name) ?? nonEmpty(report?.author_id) ?? nonEmpty(report?.author?.id);
}

/**
 * Did this reviewer write the report? Compared on the id and the display name
 * the wire carries, case-insensitively — the dictionary may have normalised a
 * spelling, and a reviewer configured as `jobs` must match the recorded
 * `Jobs`. A report with no readable author cannot be attributed and therefore
 * does not match (fail-safe: an unattributable verdict is not applied).
 */
function reportAuthorMatches(report, expected) {
  const who = String(expected ?? "").trim().toLowerCase();
  if (who === "") return true;
  const candidates = [
    report?.author?.id,
    report?.author?.display_name,
    report?.author_id,
  ];
  return candidates.some(
    (value) => typeof value === "string" && value.trim() !== "" && value.trim().toLowerCase() === who,
  );
}

function boundedFindings(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed.length <= FINDINGS_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, FINDINGS_MAX_CHARS - 1)}…`;
}

/** The most must-fix items one rejection may carry into the baseline. */
export const MUST_FIX_MAX_ITEMS = 10;

/** The most characters one must-fix item may carry. */
export const MUST_FIX_MAX_CHARS = 400;

const MUST_FIX_CHECKBOX = /^\s*[-*+]\s*\[[ xX]\]\s+(\S.*)$/;
const MUST_FIX_NUMBERED = /^\s*\d+[.)]\s+(\S.*)$/;

/**
 * The must-fix list a REJECT's findings carry.
 *
 * The review contract asks for a numbered list (`1. …`) or a checkbox list
 * (`- [ ] …`); plain bullets and prose stay context, because a reviewer's
 * explanation is not an instruction. Bounded: a verdict must never be able to
 * flood the original's 64-item acceptance baseline.
 *
 * @param {unknown} findings
 * @returns {string[]}
 */
export function mustFixItems(findings) {
  const items = [];
  for (const line of String(findings ?? "").split("\n")) {
    const match = MUST_FIX_CHECKBOX.exec(line) ?? MUST_FIX_NUMBERED.exec(line);
    if (match === null) continue;
    const text = match[1].trim();
    if (text === "") continue;
    items.push(boundMustFix(text));
    if (items.length >= MUST_FIX_MAX_ITEMS) break;
  }
  return items;
}

/**
 * Bound one must-fix item without splitting a code point and without a silent
 * cut.
 *
 * The result becomes a **frozen acceptance criterion**: every later delivery
 * and review report must repeat it character for character, so shortening it
 * silently (as `slice` + `…` did — NFKC then hides the ellipsis as `...`) makes
 * the criterion unreadable and the coverage refusal unexplainable. The marker
 * is part of the stored text and is what `commands/acceptance.mjs` names.
 *
 * @param {string} text
 * @returns {string}
 */
function boundMustFix(text) {
  const well = text.toWellFormed();
  if (well.length <= MUST_FIX_MAX_CHARS) return well;
  let cut = well.slice(0, MUST_FIX_MAX_CHARS - ACCEPTANCE_TRUNCATION_MARKER.length);
  // A trailing high surrogate means the cut landed inside a pair; `toWellFormed`
  // guarantees there are no lone surrogates other than that half.
  if (/[\uD800-\uDBFF]$/u.test(cut)) cut = cut.slice(0, -1);
  return `${cut}${ACCEPTANCE_TRUNCATION_MARKER}`;
}

/**
 * What a rejection appends to the original's baseline: the parsed list, or one
 * pointer item when the reviewer wrote prose. Silence is the one outcome a
 * rejection may not have — the next round must still owe an answer.
 *
 * @param {unknown} findings
 * @param {string} reviewRef the review card's identifier
 * @param {number} round the audited round (the original's, not the review's)
 * @returns {string[]}
 */
export function mustFixPlan(findings, reviewRef, round) {
  const items = mustFixItems(findings);
  if (items.length > 0) return items;
  return [
    `Every finding in the ${reviewRef} review of round ${round} is resolved or explicitly deferred`,
  ];
}

/**
 * Drop items the original's frozen baseline already carries, so a retried pass
 * appends nothing twice. The board dedupes too, but the plan should not ask.
 *
 * @param {object} task the original card
 * @param {string[]} items
 * @returns {string[]}
 */
function pendingMustFix(task, items) {
  const baseline = Array.isArray(task?.acceptance) ? task.acceptance : [];
  if (baseline.length === 0) return items;
  const existing = new Set(baseline.map(acceptanceKey));
  return items.filter((item) => !existing.has(acceptanceKey(item)));
}

/**
 * A stable de-duplication key for a workflow alert: the state that produced it,
 * never the clock. The loop's ledger suppresses a repeated key, so changing the
 * status, round or reason is what makes the same finding worth a new notice.
 */
function alertKey(...parts) {
  return parts.map((part) => (part === null || part === undefined ? "" : String(part))).join("|");
}

/**
 * 0033 — is the epic's current-round rollup present and faithful to its children?
 *
 * `null` means "go ahead"; an object names why the planner must not accept or
 * approve, plus a stable key for the alert ledger. The children come from the
 * board snapshot (same `tasks` the planners already receive), so this stays pure
 * and shares `rollupGapOf` with the command-layer gate.
 *
 * @param {object} epic
 * @param {object[]} tasks
 * @param {Record<string, object>} [reportsByRef]
 * @returns {{reason: string, key: string, detail: object}|null}
 */
function epicRollupIssue(epic, tasks, reportsByRef) {
  const report = reportsByRef?.[epic.identifier] ?? null;
  const children = (Array.isArray(tasks) ? tasks : [])
    .filter((task) => task?.parent_id === epic.id)
    .map((task) => ({ identifier: String(task.identifier ?? ""), status: task.status }));
  if (report === null || report.is_rollup !== true) {
    // No rollup exists, so every live child is a gap: name them, or the
    // re-dispatch says only "unverified" and the reviewer has to guess which
    // cards the missing rollup must cover.
    return {
      reason: "rollup_unverified",
      key: "",
      detail: {
        missingChildren: children.map((child) => child.identifier).filter((ref) => ref !== ""),
      },
    };
  }
  const gap = rollupGapOf({
    children,
    items: report.acceptance ?? [],
    evidence: report.evidence ?? [],
  });
  if (gap.ok) return null;
  const key = [
    ...gap.missingChildren,
    ...gap.unexpectedChildren,
    ...gap.duplicates,
    ...gap.statusMismatches.map((mismatch) => `${mismatch.ref}:${mismatch.childStatus}`),
    ...gap.uncitedChildren.map((uncited) => `${uncited.ref}:${uncited.reason}`),
  ]
    .sort()
    .join("|");
  return {
    reason: "rollup_stale",
    key,
    detail: {
      missingChildren: gap.missingChildren,
      unexpectedChildren: gap.unexpectedChildren,
      statusMismatches: gap.statusMismatches,
      duplicates: gap.duplicates,
      uncitedChildren: gap.uncitedChildren,
    },
  };
}

// ---------------------------------------------------------------------------
// Reconcile classification
// ---------------------------------------------------------------------------

/**
 * Turn `issue reconcile`'s action list into the handful that deserve a notice.
 *
 * Most verdicts are *normal*: `children_unfinished` is work in flight, and
 * `no_child_started` is a container resting in `todo` — the SLA pass already
 * watches stuck children. The ones that stay silent would otherwise make every
 * pass notify about the board's ordinary state, which is how an inspector gets
 * ignored.
 *
 * @param {{epic: string, status?: string, action: string, reason: string, child?: string, blocking?: object[]}[]} actions
 * @param {{byRef?: Map<string, object>, now?: string|number, graceMs?: number}} [input]
 * @returns {{alerts: object[], changes: object[]}}
 */
export function classifyReconcileActions(actions, input = {}) {
  const alerts = [];
  const changes = [];
  const now = instant(input.now);
  const graceMs = Number.isFinite(input.graceMs) && input.graceMs >= 0 ? input.graceMs : EMPTY_EPIC_GRACE_MS;
  const byRef = input.byRef ?? new Map();

  for (const action of Array.isArray(actions) ? actions : []) {
    const epic = String(action?.epic ?? "");
    if (epic === "") continue;
    const reason = String(action?.reason ?? "");
    if (action?.action === "start" || action?.action === "close") {
      changes.push({ epic, action: action.action, reason, ...(action.child === undefined ? {} : { child: action.child }) });
      continue;
    }
    if (QUIET_RECONCILE_REASONS.has(reason)) continue;

    if (reason === "empty_epic") {
      // A freshly created epic has no children for a moment; only a container
      // that stays empty is a finding. An unreadable creation time is not a
      // reason to suppress it — the conservative direction is to alert.
      const created = instant(byRef.get(epic)?.created_at ?? byRef.get(epic)?.createdAt);
      if (now !== null && created !== null && now - created <= graceMs) continue;
      alerts.push({
        type: "reconcile",
        reason,
        epic,
        status: action.status ?? null,
        dedupKey: alertKey("reconcile", reason, epic, ""),
      });
      continue;
    }

    const blocking = Array.isArray(action.blocking) ? action.blocking : [];
    const blockingIds = blocking
      .map((item) => String(item?.identifier ?? item ?? ""))
      .sort()
      .join(",");
    alerts.push({
      type: "reconcile",
      reason,
      epic,
      status: action.status ?? null,
      ...(blocking.length > 0 ? { blocking } : {}),
      dedupKey: alertKey("reconcile", reason, epic, blockingIds),
    });
  }
  return { alerts, changes };
}

// ---------------------------------------------------------------------------
// Dispatch: which delivered cards still need a reviewer
// ---------------------------------------------------------------------------

/**
 * Decide which `in_review` cards need a review card created.
 *
 * Review is mode-independent: an `auto` and a `human` card are dispatched
 * exactly the same way. The mode selects only who closes the original after an
 * `APPROVE` (the loop for `auto`, a person for `human`); `off` is the one mode
 * with no review — the loop auto-accepts it at delivery.
 *
 * The guards, in the order they save the most work:
 *
 *   * a truncated board read dispatches **nothing** — "already reviewed" cannot
 *     be proven over an incomplete snapshot;
 *   * a review card of its own is never reviewed again (`flow=B`);
 *   * an active review card for the same **round** covers the card; a `done`
 *     review card whose original is still `in_review` is a finding for an
 *     `auto` original (the loop closes it) and the designed waiting state for a
 *     `human` one (the person closes) — either way, not a reason to create a
 *     second one; a `canceled` one releases the key (the board's idempotency key
 *     is released by a terminal card, so recreation is the consistent move);
 *   * the reviewer must not be the card's own assignee/claimer.
 *
 * @param {{tasks?: object[], config?: object, boardTruncated?: boolean, skipRefs?: Set<string>|string[]}} input
 * @returns {{alerts: object[], actions: object[]}}
 */
export function planReviewDispatch(input = {}) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  const config = input.config ?? {};
  const maxActions = Number.isFinite(config.maxActions) && config.maxActions >= 0
    ? config.maxActions
    : DEFAULT_WORKFLOW_MAX_ACTIONS;
  const skip = input.skipRefs instanceof Set ? input.skipRefs : new Set(input.skipRefs ?? []);

  if (input.boardTruncated === true) {
    return {
      alerts: [{ type: "dispatch_skipped", reason: "board_truncated" }],
      actions: [],
    };
  }

  const byId = reviewIdentityIndex(tasks);
  const reviewsByOriginal = new Map();
  for (const task of tasks) {
    if (!isReviewCard(task, byId)) continue;
    const ref = reviewOf(task, byId);
    const list = reviewsByOriginal.get(ref) ?? [];
    list.push(task);
    reviewsByOriginal.set(ref, list);
  }

  const candidates = [];
  const alerts = [];
  /** project id → required cards waiting for a reviewer (no global early return:
   *  some projects may carry their own override). */
  const unconfigured = new Map();

  for (const task of tasks) {
    if (task?.status !== "in_review") continue;
    if (isReviewCard(task, byId)) continue;
    // `meta.flow` is a loop display convention, not a policy input: the
    // structural marker is the predicate. A malformed `flow=B` on an ordinary
    // card is treated as flow A (fail-safe: it is still reviewable).
    // The card's own decision is the gate. Nothing at the project level is
    // consulted here — the snapshot was frozen at creation — and a manual
    // review card on an `off` card is handled by its own review card's
    // outcome, not by dispatch.
    // Review is mode-independent: `auto` and `human` both get an independent
    // reviewer; the mode only selects who closes the original afterwards. `off`
    // is the one mode with no review — the loop auto-accepts it at delivery.
    const mode = acceptanceModeOf(task);
    if (mode === "off") continue;
    const ref = String(task.identifier ?? "");
    if (ref === "" || skip.has(ref)) continue;

    // The review card's assignee, carried by the reconcile request. There is no
    // project override: the card's assignee is the one decision.
    const reviewer = nonEmpty(config?.assignee);
    if (reviewer === null) {
      const project = String(task.project_id ?? "");
      unconfigured.set(project, (unconfigured.get(project) ?? 0) + 1);
      continue;
    }

    if (isSelfReview(task, reviewer)) {
      alerts.push({
        type: "self_review_not_independent",
        original: ref,
        reviewer,
        dedupKey: alertKey("self_review", ref, reviewer),
      });
      continue;
    }

    const round = roundOf(task);
    const reviews = reviewsByOriginal.get(ref) ?? [];
    const covering = reviews.filter((review) => {
      const audited = reviewRoundOf(review);
      return audited === null || audited === round;
    });
    if (covering.some((review) => !TERMINAL_STATUSES.has(review?.status))) continue;
    const done = covering.find((review) => review?.status === "done");
    if (done !== undefined) {
      // A completed review over an `auto` original that is still open is a
      // finding: the loop owns that close. Over a `human` original it is the
      // designed end of the review — the person now closes the card — so it is
      // a log-only standing state, not a finding.
      alerts.push({
        type:
          mode === "human" ? "review_awaiting_human_acceptance" : "review_done_but_original_open",
        original: ref,
        review: String(done.identifier ?? ""),
        round,
        dedupKey: alertKey(
          mode === "human" ? "review_awaiting_human" : "review_done_open",
          ref,
          done.identifier ?? "",
          round,
        ),
      });
      continue;
    }
    // Every covering review is terminal (`canceled`); the card should be reviewed
    // again, and the terminal row no longer holds the idempotency key.
    candidates.push({ task, ref, round, reviewer });
  }

  if (unconfigured.size > 0) {
    let waiting = 0;
    const projects = [];
    for (const [project, count] of unconfigured) {
      waiting += count;
      projects.push({ project: project === "" ? null : project, waiting: count });
    }
    // Not configured is not an error: the deployment runs reconcile/outcomes
    // only. It is said once, with the projects that are waiting, so a board with
    // a `required` project and no reviewer is not a silent surprise.
    alerts.push({ type: "dispatch_skipped", reason: "reviewer_not_configured", waiting, projects });
  }

  candidates.sort(
    (a, b) =>
      String(a.task.status_changed_at ?? "").localeCompare(String(b.task.status_changed_at ?? "")) ||
      a.ref.localeCompare(b.ref),
  );

  const actions = [];
  for (const { task, ref, round, reviewer } of candidates.slice(0, maxActions)) {
    actions.push(reviewAction(task, ref, round, reviewer, declaredGateFor(task, config)));
  }
  if (candidates.length > actions.length) {
    alerts.push({ type: "dispatch_capped", remaining: candidates.length - actions.length, cap: maxActions });
  }
  return { alerts, actions };
}

/**
 * The project's declared verification gate (`project.meta.review_gate`), or
 * `null`. One command per project: the reviewer runs that, not a bespoke set.
 *
 * @param {object} task
 * @param {object} config
 * @returns {string|null}
 */
function declaredGateFor(task, config) {
  const gate = config?.projectGates?.[task?.project_id];
  return typeof gate === "string" && gate.trim() !== "" ? gate.trim() : null;
}

/** The `issue create` plan for one review card. */
function reviewAction(task, ref, round, reviewer, gate = null) {
  const title = String(task.title ?? "").slice(0, 120);
  return {
    type: "create_review",
    originalRef: ref,
    projectId: task.project_id ?? null,
    reviewer,
    round,
    idem: reviewIdemKey(ref, round),
    target: `review:${ref}:r${round}`,
    title: `Review ${ref}: ${title}`,
    description: [
      `Independent acceptance review of ${ref}, delivery round ${round}.`,
      `Original card: ${ref} — ${title}`,
      "",
      "Read the original card, its description and every acceptance item, the delivery",
      `report(s) for round ${round}, the full comment trail, and — for an epic — the`,
      "child cards and the rollup report.",
      "",
      "Reference material:",
      "- The original's frozen acceptance snapshot is the source of truth.",
      `- The original's process directory .meerkat/${ref}/: card.md (the brief),`,
      "  plan.md (the worker's plan), notes, evidence, report drafts, attachments.",
      "- This review card's process directory .meerkat/<review-ref>/.",
      "- The current-round delivery report and the full comment trail.",
      "",
      "Omission check: every requirement in the description, comments and plan.md must",
      "map to an acceptance item and to evidence, or be explicitly deferred with a",
      "recorded decision. A narrowed acceptance list, an unexplained deviation",
      "from plan.md, or a missing requirement is grounds for VERDICT: REJECT.",
      "If plan.md does not exist, say so and fall back to the description and",
      "acceptance snapshot; absence alone is not a reject.",
      "",
      gate === null
        ? "No gate is declared for this project: record `n/a — none declared` and do the"
        : `Declared gate: ${gate}`,
      gate === null
        ? "targeted checks (injection, authorization, path traversal, secrets)."
        : "Run it yourself and record the command and its exit code in the report.",
      "",
      "Then deliver a report on THIS review card whose FIRST LINE is exactly:",
      "  VERDICT: APPROVE",
      "or",
      "  VERDICT: REJECT",
      "Put the findings (what you checked, and what is missing) after that line and in",
      "`leftovers`. On APPROVE every acceptance item must be addressed with evidence;",
      "on REJECT say exactly what must change.",
      "",
      "Do not move the original card, and do not move this review card either. The",
      "loop applies the verdict and closes this card after reading your report.",
    ].join("\n"),
    // 0032 — the review card's own baseline is the original's frozen baseline plus
    // the generic review checklist, so the reviewer answers each criterion by name
    // and the review report can be checked against both. The checklist grows as the
    // review contract grows, so cap the copied original dynamically: the original
    // baseline is checked separately by assertReviewEvidence, and the review card
    // itself stays inside the board's 64-item cap.
    acceptance: reviewAcceptance(task, ref),
  };
}

/** The review card's own baseline: the original's snapshot + the review checklist. */
function reviewAcceptance(task, ref) {
  const checklist = reviewChecklist(task, ref);
  const originalCap = Math.max(0, 64 - checklist.length);
  return [
    ...(Array.isArray(task.acceptance) ? task.acceptance.slice(0, originalCap) : []),
    ...checklist,
  ];
}

/** The generic items a review report must also answer. */
function reviewChecklist(task, ref) {
  /** Requirements and plan coverage are the reviewer's omission check. */
  const coverage = [
    "Every requirement in the original description, comments and plan is covered by an acceptance item or explicitly deferred with a recorded decision",
    `The delivery matches .meerkat/${ref}/plan.md, or every deviation is recorded and justified`,
  ];
  if (task.kind === "epic") {
    return [
      `Every child of ${ref} has an explicit conclusion in the rollup report`,
      "The rollup report is consistent with its evidence anchors",
      "The comment trail has no unresolved decision/defect entry",
      ...coverage,
      "Every child's scope and plan are reflected in the rollup, with no child omitted",
    ];
  }
  return [
    "The delivery report is consistent with its evidence anchors",
    "The comment trail has no unresolved decision/defect entry",
    ...coverage,
  ];
}

// ---------------------------------------------------------------------------
// Outcomes: what a verdict does to the original and to the review card
// ---------------------------------------------------------------------------

/**
 * Apply one verdict, as a plan. `verdicts` is keyed by the **review card's**
 * `identifier` (the runner reads each in-review review card's reports before
 * calling this).
 *
 * The loop always closes the review card it dispatched. The verdict on the
 * **original** is applied whenever the workflow channel is on — otherwise a
 * rejected card would wait for a human to close the review card before it could
 * be reworked, and the automation would have no point.
 *
 * @param {{
 *   tasks?: object[],
 *   verdicts?: Record<string, {ok: boolean, verdict?: string, findings?: string, findingsFull?: string, reason?: string, report?: object}>,
 *   config?: object,
 *   boardTruncated?: boolean,
 *   now?: string|number,
 * }} input
 * @returns {{alerts: object[], actions: object[]}}
 */
export function planReviewOutcomes(input = {}) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  const verdicts = input.verdicts ?? {};
  // 0038 — the review card is always the loop's to close. `human` is a card
  // mode, not a flag on the review's closure.
  const closeReview = true;
  const now = instant(input.now);
  const agingMs =
    Number.isFinite(input.config?.reviewAgingMs) && input.config.reviewAgingMs > 0
      ? input.config.reviewAgingMs
      : DEFAULT_REVIEW_AGING_MS;

  const byRef = new Map();
  for (const task of tasks) {
    if (typeof task?.identifier === "string" && task.identifier !== "") byRef.set(task.identifier, task);
    if (typeof task?.id === "string" && task.id !== "") byRef.set(task.id, task);
  }
  const byId = reviewIdentityIndex(tasks);

  const alerts = [];
  const actions = [];

  const reopenMax =
    Number.isFinite(input.config?.reviewReopenMax) && input.config.reviewReopenMax >= 0
      ? input.config.reviewReopenMax
      : DEFAULT_REVIEW_REOPEN_MAX;
  const retriesOf = (review) => intOrNull(review?.meta?.review_retry) ?? 0;
  // A verdict the loop cannot apply is re-dispatched, not parked. The retry
  // marker is written by the runner before the two-hop move, so a crash between
  // the hops is recovered (see the `in_progress` branch below). The note names
  // the attempt bound and the specific gap; at the bound the same gap reaches
  // the human's question.
  const reopenOrExhausted = ({ review, reviewRef, originalRef, round, reason, detail = {} }) => {
    const retry = retriesOf(review);
    if (retry < reopenMax) {
      actions.push({
        type: "reopen_review",
        reviewStatus: review.status,
        reviewRef,
        originalRef,
        round,
        retry: retry + 1,
        reason,
        note: reopenNoteFor({ reason, retry: retry + 1, retryMax: reopenMax, detail }),
      });
      return;
    }
    alerts.push({
      type: "review_retries_exhausted",
      review: reviewRef,
      original: originalRef,
      reason,
      retries: retry,
      ...detail,
      dedupKey: alertKey("review_retries_exhausted", reviewRef, reason),
    });
    // An exhausted review is a dead end unless the original is parked too. The
    // card is not yanked while a worker holds it; a later pass will see it in
    // `todo`/`in_review` and hold it then.
    const original = byRef.get(originalRef);
    const originalRound = intOrNull(original?.delivery_round) ?? round;
    const holdAt = Date.parse(String(original?.meta?.loop_hold_at ?? ""));
    const movedAt = Date.parse(String(original?.status_changed_at ?? ""));
    const sameRound = String(original?.meta?.loop_hold_round ?? "") === String(originalRound);
    const alreadyHeld =
      typeof original?.meta?.loop_hold_code === "string" &&
      original.meta.loop_hold_code !== "" &&
      sameRound &&
      !(Number.isFinite(holdAt) && Number.isFinite(movedAt) && movedAt > holdAt);
    if (
      original !== undefined &&
      (original.status === "todo" || original.status === "in_review") &&
      !(sameRound && !alreadyHeld)
    ) {
      actions.push({
        type: "hold_card",
        original_ref: originalRef,
        review_ref: reviewRef,
        review_status: review.status ?? null,
        round: originalRound,
        code: "review_reopen_exhausted",
        e_code: "E2",
        blocked_reason: "decision",
        held: alreadyHeld,
        close_review: true,
        marker: {
          loop_hold_code: "review_reopen_exhausted",
          loop_hold_round: String(originalRound),
          loop_hold_retry_base: String(retry),
          loop_hold_e_code: "E2",
          loop_hold_at: Number.isFinite(now) ? new Date(now).toISOString() : new Date().toISOString(),
        },
        question: holdQuestionFor({
          ref: originalRef,
          code: "review_reopen_exhausted",
          round: originalRound,
          base: retry,
          gap: detail,
        }),
      });
    }
  };

  for (const review of tasks) {
    if (!isReviewCard(review, byId)) continue;
    const reviewRef = String(review.identifier ?? "");
    if (reviewRef === "") continue;
    if (TERMINAL_STATUSES.has(review.status)) continue;

    const originalRef = reviewOf(review, byId);
    const original = byRef.get(originalRef);
    if (original === undefined) {
      // On a truncated snapshot, "not in the snapshot" is not the same as
      // "gone": the original may sit below the read cap. Keep the finding (an
      // unknown must not become silence) but say it is undecidable, and use a
      // distinct key so the exact state keeps its existing ledger entry.
      const undecidable = input.boardTruncated === true;
      alerts.push({
        type: "original_unseen",
        review: reviewRef,
        original: originalRef,
        ...(undecidable ? { reason: "board_truncated", undecidable: true } : {}),
        dedupKey: undecidable
          ? alertKey("original_unseen", reviewRef, originalRef, "board_truncated")
          : alertKey("original_unseen", reviewRef, originalRef),
      });
      continue;
    }

    // The original is gone (canceled): the review has nothing to accept. Cleanup
    // is unconditional — there is no human decision left to make, and a
    // terminal-by-cancellation original must not leave a live card.
    if (original.status === "canceled") {
      actions.push({ type: "cancel_review", reviewStatus: review.status, reviewRef, originalRef, reason: "original_canceled" });
      continue;
    }

    const round = reviewRoundOf(review);
    const originalRound = roundOf(original);
    // The marker is written with the round the card is on **after** the move out
    // of `in_review` (`round + 1`), so equality here means "the rework this
    // review ordered is the one the card is currently on".
    const reworkApplied = intOrNull(original.meta?.rework_round) === originalRound;

    if (round !== null && round !== originalRound) {
      // The original has moved past the round this review audited. Two readings:
      //
      //   * **the review caused the move** — rejecting bumps the round, and the
      //     loop died mid-rework. Finish the half-applied rework rather than
      //     calling the card stale;
      //   * **a newer delivery happened** — the verdict is history. Applying it
      //     would accept work it never saw, so close the card (or leave it for a
      //     human) without touching the original.
      if (reworkApplied && (original.status === "in_progress" || original.status === "todo")) {
        if (original.status === "in_progress" && original.kind !== "epic") {
          actions.push({
            type: "reject_task_finish",
            reviewStatus: review.status,
            reviewRef,
            originalRef,
            round: originalRound,
            // The loop died after the round bump and before (or after) the
            // baseline append. Re-reading the verdict here would apply findings
            // that have not been author-checked, so only the pointer item is
            // re-proposed; the board's dedupe makes a completed append a no-op.
            mustFix: pendingMustFix(original, mustFixPlan("", reviewRef, round)),
            closeReview: true,
          });
        } else {
          actions.push({
            type: "close_review",
            reviewStatus: review.status,
            reviewRef,
            originalRef,
            round,
            reason: "rework_applied",
            closeReview: true,
          });
        }
        continue;
      }
      // 0038 — the review card is always the loop's to close; `human` is a card
      // mode, not a flag on the review's closure.
      actions.push({ type: "close_review", reviewStatus: review.status, reviewRef, originalRef, round, reason: "round_mismatch", closeReview: true });
      continue;
    }

    // Crash recovery: the retry marker is written before the two-hop move. An
    // `in_progress` review card whose heartbeat is not newer than that marker
    // died between the hops; a fresh heartbeat means it was re-claimed after
    // the marker, so leave it alone.
    if (review.status === "in_progress") {
      const marker = instant(review.meta?.review_reopen_at);
      const beat = instant(review.heartbeat_at);
      if (marker !== null && (beat === null || beat <= marker)) {
        actions.push({
          type: "reopen_review",
          reviewStatus: "in_progress",
          reviewRef,
          originalRef,
          round,
          retry: retriesOf(review),
          reason: "reopen_interrupted",
        });
        continue;
      }
    }

    const verdict = verdicts[reviewRef];
    if (verdict === undefined || verdict?.ok !== true) {
      // A review card that has not reported yet is simply in flight. One that
      // *has* a report the loop cannot read is re-dispatched for a bounded
      // second review; after the bound it is a human's. One that never reports
      // at all is now the loop's own wait — the SLA pass stopped watching the
      // original when this card was created, so the aging check keeps a silent
      // reviewer from disappearing.
      if (review.status === "in_review") {
        const reason = verdict?.reason ?? "not_read";
        alerts.push({
          type: "verdict_unreadable",
          review: reviewRef,
          original: originalRef,
          reason,
          dedupKey: alertKey("verdict_unreadable", reviewRef, reason),
        });
        // A done original has nothing left to review: re-dispatching would send
        // the reviewer to a card whose Step 0 fails every time. Leave it for a
        // human to cancel.
        if (original.status !== "done") {
          reopenOrExhausted({ review, reviewRef, originalRef, round, reason });
        }
      } else if (now !== null) {
        const age = now - (instant(review.status_changed_at) ?? instant(review.created_at) ?? now);
        if (age >= agingMs) {
          alerts.push({
            type: "review_aging",
            review: reviewRef,
            original: originalRef,
            status: review.status ?? null,
            ageMs: age,
            thresholdMs: agingMs,
            dedupKey: alertKey("review_aging", reviewRef, review.status ?? null, round),
          });
        }
      }
      continue;
    }

    // The verdict must come from the card's own reviewer. The board has no
    // per-agent ACL, so this is the loop's half of the separation: a report
    // written by anybody else is not a verdict, whatever it says.
    // The review card's own assignee is the reviewer; the board has no config
    // fallback to invent one.
    const expectedReviewer =
      nonEmpty(review.assignee?.display_name)
      ?? nonEmpty(review.assignee_id);
    if (expectedReviewer !== null && !reportAuthorMatches(verdict.report, expectedReviewer)) {
      alerts.push({
        type: "review_report_not_by_reviewer",
        review: reviewRef,
        original: originalRef,
        expected: expectedReviewer,
        author: reportAuthor(verdict.report),
        dedupKey: alertKey("not_reviewer", reviewRef, reportAuthor(verdict.report) ?? "unknown"),
      });
      continue;
    }

    const findings = String(verdict.findings ?? "");
    // The baseline is parsed from the unbounded text: the display bound above
    // would otherwise cut a numbered line and freeze the fragment silently.
    const mustFixSource = String(verdict.findingsFull ?? verdict.findings ?? "");
    const closeReview = true;

    if (original.status === "in_review") {
      if (verdict.verdict === "APPROVE") {
        // 0033 — an epic APPROVE is only as good as its rollup. A missing or
        // stale one is decided here for the same reason as 0032's baseline:
        // the write gate would refuse the approval, and one standing alert is
        // better than a failed action every tick.
        if (original.kind === "epic") {
          const issue = epicRollupIssue(original, tasks, input.reportsByRef);
          if (issue !== null) {
            alerts.push({
              type: "verdict_incomplete",
              review: reviewRef,
              original: originalRef,
              reason: issue.reason,
              ...issue.detail,
              dedupKey: alertKey("verdict_incomplete", reviewRef, issue.reason, issue.key),
            });
            reopenOrExhausted({
              review,
              reviewRef,
              originalRef,
              round,
              reason: issue.reason,
              detail: detailOf(issue.detail),
            });
            continue;
          }
        }
        // 0032 — an APPROVE over a report that does not answer every baseline
        // criterion is not an approval. The write gate would refuse it; deciding
        // it here keeps the refusal out of the failed-action noise.
        const baseline = Array.isArray(original.acceptance) ? original.acceptance : [];
        if (original.kind !== "epic" && baseline.length > 0) {
          const coverage = coverageOf({
            baseline,
            reportItems: verdict.report?.acceptance ?? [],
            includeExtras: true,
          });
          if (!coverage.ok) {
            const key = [
              ...coverage.missing.map((item) => item.key),
              ...coverage.blocking.map((item) => `${item.key}:${item.status}`),
            ]
              .sort()
              .join("|");
            alerts.push({
              type: "verdict_incomplete",
              review: reviewRef,
              original: originalRef,
              missing: coverage.missing.map((item) => item.text),
              blocking: coverage.blocking.map((item) => item.text),
              dedupKey: alertKey("verdict_incomplete", reviewRef, key),
            });
            reopenOrExhausted({
              review,
              reviewRef,
              originalRef,
              round,
              reason: "acceptance_incomplete",
              detail: detailOf({
                missing: coverage.missing.map((item) => item.text),
                blocking: coverage.blocking.map((item) => item.text),
              }),
            });
            continue;
          }
        }
        // The same two claims the board refuses at `done`: a `met` that names no
        // anchor, and an APPROVE whose reviewer ran nothing. Mirroring them here
        // keeps the loop from planning a write the gate would refuse on every
        // tick (a livelock, not a retry).
        const verdictEvidence = evidenceFromJson(verdict.report?.evidence).items;
        const unsupported = unsupportedClaimsOf({
          reportItems: verdict.report?.acceptance ?? [],
          evidence: verdictEvidence,
        });
        const commandless = !evidenceHasCommand(verdictEvidence);
        if (unsupported.length > 0 || commandless) {
          const reason = commandless ? "no_command_evidence" : "evidence_missing";
          alerts.push({
            type: "verdict_unsupported",
            review: reviewRef,
            original: originalRef,
            reason,
            unsupported: unsupported.map((item) => item.text),
            dedupKey: alertKey(
              "verdict_unsupported",
              reviewRef,
              reason,
              unsupported.map((item) => item.key).sort().join("|"),
            ),
          });
          reopenOrExhausted({
            review,
            reviewRef,
            originalRef,
            round,
            reason,
            detail: detailOf({ unsupported: unsupported.map((item) => item.text) }),
          });
          continue;
        }
        // The verdict is recorded the same way in both reviewed modes; only the
        // close differs. `auto` — the loop accepts the original and closes the
        // review card. `human` — the loop records the round-scoped verdict on
        // the original and closes the review card, leaving the original in
        // `in_review` for a person. `off` keeps its own path: an ad-hoc review
        // card's verdict is noted and the card closed, but the original's own
        // mode owns acceptance.
        //
        // The marker is written with the round the original is on now; a crash
        // after it but before the close is recovered on the next pass (`held`).
        const mode = acceptanceModeOf(original);
        if (mode === "auto" || mode === "human") {
          // Each executor writes a different marker before its note:
          //   * auto  — `approve` writes accepted_by / accepted_round;
          //   * human — `record_verdict` writes review_verdict / review_verdict_round.
          // A marker from an earlier round is history, not a half-applied action.
          if (mode === "auto") {
            const held =
              nonEmpty(original.meta?.accepted_by) !== null &&
              String(original.meta?.accepted_round ?? "") === String(originalRound);
            actions.push({
              type: "approve",
              reviewStatus: review.status,
              reviewRef,
              originalRef,
              round: originalRound,
              closeReview,
              acceptedBy: LOOP_ACCEPTOR,
              ...(held ? { held } : {}),
            });
          } else {
            const held =
              String(original.meta?.review_verdict ?? "") === "approve" &&
              String(original.meta?.review_verdict_round ?? "") === String(originalRound);
            // The review card is still the loop's to close; the original is not.
            actions.push({
              type: "record_verdict",
              reviewStatus: review.status,
              reviewRef,
              originalRef,
              round: originalRound,
              reason: "verdict_recorded",
              closeReview,
              ...(held ? { held } : {}),
            });
          }
        } else {
          actions.push({
            type: "close_review",
            reviewStatus: review.status,
            reviewRef,
            originalRef,
            round: originalRound,
            reason: "verdict_recorded",
            closeReview,
          });
        }
        continue;
      }
      // Leaving `in_review` bumps the delivery round by exactly one
      // (`domain/status.mjs#bumpsDeliveryRound`). The marker is written with
      // that **new** round, so crash recovery compares it against the card's
      // current `delivery_round` rather than the round the review audited.
      const reworkRound = originalRound + 1;
      // The marker is written with that new round; a move refused after it is
      // retried on the next pass without re-posting the rejection (`held`).
      const reworkHeld = intOrNull(original.meta?.rework_round) === reworkRound;
      // The rejection budget counts applied rejections only. On a held retry the
      // marker was already written, so the count must not move again.
      const { rejects, base: rejectBase, max: rejectMax } = reviewRejectEpoch(
        original,
        input.config ?? {},
      );
      const writtenRejects = reworkHeld ? rejects : rejects + 1;
      // The findings must survive the round: they are appended to the
      // original's frozen baseline by the executor, so the next round's report
      // template and the next review card's baseline both carry them. A reject
      // with no numbered list still leaves a pointer item — silence is the one
      // outcome a rejection may not have.
      const mustFix = pendingMustFix(original, mustFixPlan(mustFixSource, reviewRef, originalRound));
      if (original.kind === "epic") {
        actions.push({
          type: "reject_epic",
          reviewStatus: review.status,
          reviewRef,
          originalRef,
          round: originalRound,
          reworkRound,
          projectId: original.project_id ?? null,
          assigneeId: original.assignee_id ?? null,
          originalTitle: String(original.title ?? ""),
          // A fix child is a loop artifact: it is closed by the agent that
          // repairs the container, never held for review or a human.
          acceptanceMode: "off",
          findings,
          mustFix,
          reviewRejects: writtenRejects,
          closeReview,
          ...(reworkHeld ? { held: reworkHeld } : {}),
        });
      } else {
        actions.push({
          type: "reject_task",
          reviewStatus: review.status,
          reviewRef,
          originalRef,
          round: originalRound,
          reworkRound,
          findings,
          mustFix,
          reviewRejects: writtenRejects,
          closeReview,
          ...(reworkHeld ? { held: reworkHeld } : {}),
        });
      }
      // The bound is enforced in this same tick: the reject leaves the card in
      // `todo`, and poll could claim it before the next workflow pass. The
      // breaker is the crash fallback if this process dies first.
      if (writtenRejects - rejectBase >= rejectMax) {
        actions.push({
          type: "hold_card",
          original_ref: originalRef,
          review_ref: reviewRef,
          review_status: review.status ?? null,
          round: reworkRound,
          code: "rework_cap",
          e_code: "E2",
          blocked_reason: "decision",
          held: false,
          close_review: false,
          marker: {
            loop_hold_code: "rework_cap",
            loop_hold_round: String(reworkRound),
            // The count this hold parks at; the next epoch starts here.
            loop_hold_retry_base: String(writtenRejects),
            loop_hold_e_code: "E2",
            loop_hold_at: Number.isFinite(now) ? new Date(now).toISOString() : new Date().toISOString(),
          },
          question: holdQuestionFor({
            ref: originalRef,
            code: "rework_cap",
            round: reworkRound,
            base: writtenRejects,
            rejects: writtenRejects,
          }),
        });
      }
      continue;
    }

    // Crash recovery: the verdict was applied, the loop died before closing the
    // review card. The state left on the original says which half landed.
    if (original.status === "done") {
      if (verdict.verdict === "APPROVE") {
        actions.push({ type: "close_review", reviewStatus: review.status, reviewRef, originalRef, round: originalRound, reason: "already_approved", closeReview });
      } else {
        alerts.push({
          type: "verdict_conflict",
          review: reviewRef,
          original: originalRef,
          reason: "original_done_but_rejected",
          dedupKey: alertKey("verdict_conflict", reviewRef, "original_done_but_rejected"),
        });
      }
      continue;
    }

    if (reworkApplied) {
      if (original.status === "in_progress" && original.kind !== "epic") {
        actions.push({
          type: "reject_task_finish",
          reviewStatus: review.status,
          reviewRef,
          originalRef,
          round: originalRound,
          closeReview,
        });
        continue;
      }
      // `todo` for a task, `in_progress` for an epic (its fix child exists and
      // keeps the container from re-closing): the rejection has been applied.
      actions.push({ type: "close_review", reviewStatus: review.status, reviewRef, originalRef, round: originalRound, reason: "rework_applied", closeReview });
      continue;
    }

    alerts.push({
      type: "original_unexpected_status",
      review: reviewRef,
      original: originalRef,
      status: original.status ?? null,
      dedupKey: alertKey("unexpected", reviewRef, original.status ?? null),
    });
  }

  return { alerts, actions };
}

// ---------------------------------------------------------------------------
// Auto-accept: cards that do not require a review
// ---------------------------------------------------------------------------

/**
 * Decide which `in_review` cards can be closed directly because they do not
 * require an independent review.
 *
 * This is the `off` half of the 0038 model. Whether an `off` original may be
 * completed is decided by its own acceptance mode, exactly as it is for any
 * other `done` write. The loop executes the plan under the automation id `Board`
 * (kind `system`).
 *
 * Guards:
 *
 *   * a truncated board read accepts nothing — "there is no open review card"
 *     cannot be proven over an incomplete snapshot;
 *   * only flow-A, non-review, `acceptance_mode = off` cards;
 *   * a current-round review card that is **not canceled** blocks — a human or
 *     the loop put the card into review on purpose, so the review outcome owns
 *     it. A canceled review released the key and does not block;
 *   * `held` recovers a crash after the marker was written but before the move.
 *
 * @param {{
 *   tasks?: object[],
 *   config?: object,
 *   boardTruncated?: boolean,
 *   skipRefs?: Set<string>|string[],
 * }} input
 * @returns {{alerts: object[], actions: object[]}}
 */
export function planAutoAccept(input = {}) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  const config = input.config ?? {};
  const maxActions =
    Number.isFinite(config.maxActions) && config.maxActions >= 0
      ? config.maxActions
      : DEFAULT_WORKFLOW_MAX_ACTIONS;
  const skip = input.skipRefs instanceof Set ? input.skipRefs : new Set(input.skipRefs ?? []);

  if (input.boardTruncated === true) {
    return {
      alerts: [{ type: "auto_accept_skipped", reason: "board_truncated" }],
      actions: [],
    };
  }

  const byId = reviewIdentityIndex(tasks);
  const reviewsByOriginal = new Map();
  for (const task of tasks) {
    if (!isReviewCard(task, byId)) continue;
    const ref = reviewOf(task, byId);
    const list = reviewsByOriginal.get(ref) ?? [];
    list.push(task);
    reviewsByOriginal.set(ref, list);
  }

  const candidates = [];
  const alerts = [];
  for (const task of tasks) {
    if (task?.status !== "in_review") continue;
    if (isReviewCard(task, byId)) continue;
    if (acceptanceModeOf(task) !== "off") continue;

    const ref = String(task.identifier ?? "");
    if (ref === "" || skip.has(ref)) continue;

    const round = roundOf(task);
    const reviews = (reviewsByOriginal.get(ref) ?? []).filter((review) => {
      const audited = reviewRoundOf(review);
      return audited === null || audited === round;
    });
    // A review card that is not canceled is a deliberate review of this round.
    // Let its outcome (or a human) finish the card; auto-accepting over it would
    // defeat the review someone asked for.
    if (reviews.some((review) => review?.status !== "canceled")) continue;

    // 0033 — a container's evidence is its rollup, not its own (informational)
    // baseline. The planner holds the same rule as the write gate: a current
    // round rollup that describes every child, with the children read off the
    // board snapshot.
    if (task.kind === "epic") {
      const issue = epicRollupIssue(task, tasks, input.reportsByRef);
      if (issue !== null) {
        alerts.push({
          type: "auto_accept_skipped",
          original: ref,
          reason: issue.reason,
          ...issue.detail,
          dedupKey: alertKey("auto_accept_skipped", ref, issue.reason, issue.key),
        });
        continue;
      }
    }

    // 0032 — an empty baseline is vacuous (no report needed); a non-empty one
    // is covered only by a current-round delivery report. This is the planner's
    // copy of the write gate, so a broken delivery produces one standing alert
    // rather than a failed action every tick.
    const baseline = Array.isArray(task.acceptance) ? task.acceptance : [];
    if (task.kind !== "epic" && baseline.length > 0) {
      const report = input.reportsByRef?.[ref] ?? null;
      if (report === null) {
        alerts.push({
          type: "auto_accept_skipped",
          reason: "acceptance_unverified",
          original: ref,
          dedupKey: alertKey("auto_accept_skipped", ref, "acceptance_unverified"),
        });
        continue;
      }
      const coverage = coverageOf({
        baseline,
        reportItems: report.acceptance ?? [],
        includeExtras: true,
      });
      if (!coverage.ok) {
        const key = [
          ...coverage.missing.map((item) => item.key),
          ...coverage.blocking.map((item) => `${item.key}:${item.status}`),
        ]
          .sort()
          .join("|");
        alerts.push({
          type: "auto_accept_skipped",
          reason: "acceptance_incomplete",
          original: ref,
          missing: coverage.missing.map((item) => item.text),
          blocking: coverage.blocking.map((item) => item.text),
          dedupKey: alertKey("auto_accept_skipped", ref, "acceptance_incomplete", key),
        });
        continue;
      }
    }

    const held =
      nonEmpty(task?.meta?.accepted_by) !== null &&
      String(task?.meta?.accepted_round ?? "") === String(round);
    candidates.push({ task, ref, round, held });
  }

  candidates.sort(
    (a, b) =>
      String(a.task.status_changed_at ?? "").localeCompare(String(b.task.status_changed_at ?? "")) ||
      a.ref.localeCompare(b.ref),
  );

  const actions = candidates.slice(0, maxActions).map(({ ref, round, held }) => ({
    type: "auto_accept",
    originalRef: ref,
    round,
    acceptedBy: LOOP_AUTO_ACCEPTOR,
    held,
  }));
  if (candidates.length > actions.length) {
    alerts.push({
      type: "auto_accept_capped",
      remaining: candidates.length - actions.length,
      cap: maxActions,
    });
  }
  return { alerts, actions };
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

/**
 * The whole workflow decision for one tick: reconcile notices, then outcomes,
 * then auto-accept, then dispatch — and dispatch is told what outcomes and
 * auto-accept already handled, so a card approved in this same pass is not
 * immediately re-dispatched.
 *
 * @param {{
 *   tasks?: object[],
 *   verdicts?: Record<string, object>,
 *   reconcileActions?: object[],
 *   config?: object,
 *   boardTruncated?: boolean,
 *   now?: string|number,
 * }} input
 * @returns {{alerts: object[], actions: object[], changes: object[], summary: object}}
 */
export function planWorkflowTick(input = {}) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  const config = input.config ?? {};

  const byRef = new Map();
  for (const task of tasks) {
    if (typeof task?.identifier === "string" && task.identifier !== "") byRef.set(task.identifier, task);
    if (typeof task?.id === "string" && task.id !== "") byRef.set(task.id, task);
  }

  const reconcile = classifyReconcileActions(input.reconcileActions ?? [], {
    byRef,
    now: input.now ?? null,
  });
  const outcomes = planReviewOutcomes({
    tasks,
    verdicts: input.verdicts ?? {},
    reportsByRef: input.reportsByRef ?? {},
    config,
    boardTruncated: input.boardTruncated === true,
    now: input.now ?? null,
  });

  const breakers = planLoopBreakers({
    tasks,
    config,
    boardTruncated: input.boardTruncated === true,
    now: input.now ?? null,
  });
  const heldRefs = new Set(breakers.actions.map((action) => action.original_ref));
  // The stop signal wins over an outcome planned from the same snapshot: at the
  // rework bound the pass emits `hold_card`, and an `approve` for the same card
  // would land it and un-park it in the same tick. `autoAccept` already reads
  // `heldRefs`; the review outcomes must too.
  const outcomeActions = outcomes.actions.filter(
    (action) => !heldRefs.has(action.originalRef),
  );

  const autoAcceptPlan = planAutoAccept({
    tasks,
    reportsByRef: input.reportsByRef ?? {},
    config,
    boardTruncated: input.boardTruncated === true,
    skipRefs: new Set([...outcomeActions.map((action) => action.originalRef), ...heldRefs]),
  });

  const handled = new Set(
    [...heldRefs, ...[...outcomeActions, ...autoAcceptPlan.actions].map((action) => action.originalRef)],
  );
  const dispatch = planReviewDispatch({
    tasks,
    config,
    boardTruncated: input.boardTruncated === true,
    skipRefs: handled,
  });

  const cap = Number.isFinite(config.maxActions) && config.maxActions >= 0
    ? config.maxActions
    : DEFAULT_WORKFLOW_MAX_ACTIONS;
  // Holds come first: a backlog of reviews must never starve the stop signal.
  const planned = [
    ...breakers.actions,
    ...outcomeActions,
    ...autoAcceptPlan.actions,
    ...dispatch.actions,
  ];
  const actions = planned.slice(0, Math.max(cap, breakers.actions.length));
  // A same-tick hold is planned directly after its reject. A small cap must not
  // split the pair: the reject alone leaves the card in `todo` at the bound, and
  // poll can claim it before the next workflow pass — the race the hold closes.
  // Planner actions are mixed-case before the wire rename (`reject_task` carries
  // `originalRef`, `hold_card` carries `original_ref`), so read both.
  const originalRefOf = (action) => action.original_ref ?? action.originalRef;
  const rejected = new Set(actions.map(originalRefOf));
  const pairedHolds = planned.filter(
    (action) =>
      action.type === "hold_card" &&
      !actions.includes(action) &&
      rejected.has(originalRefOf(action)),
  );
  if (pairedHolds.length > 0) actions.push(...pairedHolds);
  const dropped = planned.length - actions.length;

  const alerts = [
    ...reconcile.alerts,
    ...outcomes.alerts,
    ...autoAcceptPlan.alerts,
    ...dispatch.alerts,
  ];
  if (dropped > 0) {
    // The combined slice is the one place work can disappear without a word.
    // Keep `dispatch_capped` (log-only) for the dispatch-only overflow; this
    // alert is the notified signal, keyed by the cap so a backlog change does
    // not re-notify.
    alerts.push({
      type: "actions_capped",
      cap,
      dropped,
      outcomes: outcomeActions.length,
      autoAccept: autoAcceptPlan.actions.length,
      dispatch: dispatch.actions.length,
      dedupKey: alertKey("actions_capped", cap),
    });
  }

  const count = (type) => actions.filter((action) => action.type === type).length;
  return {
    alerts,
    actions,
    changes: reconcile.changes,
    summary: {
      reconciled: reconcile.changes.length,
      approved: count("approve"),
      // A held action is a crash recovery: the marker is already on the card,
      // so only land/move/close remain. It is a different count from a new
      // hold, and both stay on the wire.
      held_recovered: actions.filter((action) => action.held === true).length,
      rejected: count("reject_task") + count("reject_task_finish") + count("reject_epic"),
      dispatched: count("create_review"),
      held: count("hold_card"),
      autoAccepted: count("auto_accept"),
      closed: count("close_review") + count("cancel_review") + count("record_verdict"),
      actions: actions.length,
      alerts: alerts.length,
    },
  };
}
