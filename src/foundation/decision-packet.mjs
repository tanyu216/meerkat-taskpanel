/**
 * The director's decision packet (ADR 0027 §6.2/§6.3, TP-0365).
 *
 * A `replan` or `checkpoint` row used to hand the director an evidence dump:
 * the card, the increment and the last review were three reads the turn had to
 * perform before it could decide. This module is the **one pure derivation** of
 * that snapshot, so the loop and the prompt cannot disagree about what the row
 * carried, and the turn starts from a bounded summary instead of a raw dump.
 *
 * The card's own facts (round, cadence, digest, previous plan) come from
 * `evolution-facts.mjs` — one meta decoder in foundation, never a second copy.
 * The increment and the newest review are already-read inputs.
 *
 * The packet is a **snapshot, never a source of truth**: the card and the row's
 * own read commands stay the truth and the fallback. A read that failed on the
 * row path is not papered over here — the caller omits the packet.
 *
 * Every field is optional and every malformed value is read as absent; nothing
 * throws.
 *
 * Node builtins only; no import from `src/core` or `src/orchestrator`.
 */

import {
  EVOLUTION_MAX_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_DEFAULT,
  UNKNOWN_VALUE,
} from "./constants.mjs";
import { evolutionFactsOf } from "./evolution-facts.mjs";

/** The packet's stored shape version; a reader that sees another value ignores it. */
export const DECISION_PACKET_VERSION = 1;

/** The rendered bound. The prompt is a page of a turn, not an evidence archive. */
export const DECISION_PACKET_MAX_CHARS = 1600;

/** Must-fix is one round's ledger: five items, each one paragraph. */
export const DECISION_PACKET_MUST_FIX_MAX = 5;
export const DECISION_PACKET_MUST_FIX_CHARS = 160;

/** Increment and previous-plan refs are named, not enumerated past a screenful. */
export const DECISION_PACKET_REFS_MAX = 12;

const VERDICT_LINE = /^VERDICT\s*:\s*(APPROVE|REJECT)\b/i;

function intOrNull(value) {
  const number = typeof value === "number" ? value : Number.parseInt(String(value ?? "").trim(), 10);
  return Number.isInteger(number) ? number : null;
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** The first line's verdict, or `null` when the report states none. */
function verdictOf(conclusion) {
  const text = nonEmpty(conclusion);
  if (text === null) return null;
  const match = VERDICT_LINE.exec(text.split("\n")[0].trim());
  return match === null ? null : match[1].toUpperCase();
}

/** The bounded counts/metric/hash/must-fix cache of one reviewed round. */
function digestOf(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const round = intOrNull(raw.round);
  if (round === null) return null;
  const metric = typeof raw.metric === "number" && Number.isFinite(raw.metric) ? raw.metric : null;
  const mustFix = [];
  for (const item of Array.isArray(raw.must_fix) ? raw.must_fix : []) {
    const text = nonEmpty(item);
    if (text === null) continue;
    mustFix.push(
      text.length > DECISION_PACKET_MUST_FIX_CHARS ? text.slice(0, DECISION_PACKET_MUST_FIX_CHARS) : text,
    );
    if (mustFix.length >= DECISION_PACKET_MUST_FIX_MAX) break;
  }
  return {
    round,
    met: intOrNull(raw.met) ?? 0,
    partial: intOrNull(raw.partial) ?? 0,
    not_met: intOrNull(raw.not_met) ?? 0,
    metric,
    plan_hash: nonEmpty(raw.plan_hash),
    must_fix: mustFix,
  };
}

/**
 * Build the bounded snapshot of one decision round.
 *
 * @param {{card?: object|null, action?: object|null, increment?: unknown,
 *   reviewReport?: object|null}} [input]
 *   `card` is the evolution's wire task, `action` the `replan_evolution` /
 *   `dispatch_evolution_plan` action (its `digest` is the reviewed round's, and
 *   is preferred when present), `increment` the reviewed round's cards and
 *   `reviewReport` the newest review's report (`{round, conclusion}`).
 * @returns {object}
 */
export function buildDecisionPacket(input = {}) {
  const action = input?.action ?? null;
  const facts = evolutionFactsOf(input?.card ?? null, {
    reviewReport: input?.reviewReport ?? null,
  });

  // The action names the round being planned; `facts.round` is the card's
  // delivery round and agrees on both decision paths.
  const round = intOrNull(action?.rework_round) ?? intOrNull(action?.round) ?? facts.round;
  // The reject path writes the fresh digest to the card before it dispatches;
  // the action's copy is preferred so the packet cannot lag a failed write.
  const digest = digestOf(action?.digest) ?? digestOf(facts.digest);

  const planRefs = [];
  for (const ref of Array.isArray(facts.last_plan?.refs) ? facts.last_plan.refs : []) {
    const text = nonEmpty(ref);
    if (text === null) continue;
    planRefs.push(text);
    if (planRefs.length >= DECISION_PACKET_REFS_MAX) break;
  }

  const increment = [];
  for (const child of Array.isArray(input?.increment) ? input.increment : []) {
    if (child === null || typeof child !== "object") continue;
    const ref = nonEmpty(child.identifier);
    if (ref === null) continue;
    increment.push({ ref, status: nonEmpty(child.status) });
    if (increment.length >= DECISION_PACKET_REFS_MAX) break;
  }

  const report = input?.reviewReport;
  const reviewRound = report !== null && typeof report === "object" ? intOrNull(report.round) : null;
  const lastReview =
    reviewRound === null ? null : { round: reviewRound, verdict: verdictOf(report.conclusion) };

  return {
    version: DECISION_PACKET_VERSION,
    round,
    max_rounds: facts.max_rounds,
    slice_rounds: facts.slice_rounds,
    checkpoint_round: facts.checkpoint_round,
    digest,
    increment,
    plan_refs: planRefs,
    last_review: lastReview,
  };
}

/** Render one packet's lines, bounded by `max` with the marker inside the bound. */
function fit(lines, max) {
  const marker = "[truncated]";
  const text = lines.join("\n");
  if (text.length <= max) return text;
  const kept = [];
  let length = 0;
  for (const line of lines) {
    const next = kept.length === 0 ? line : `\n${line}`;
    // The marker always gets its own line inside the bound.
    if (length + next.length + 1 + marker.length > max) break;
    kept.push(line);
    length += next.length;
  }
  return kept.length === 0 ? marker : `${kept.join("\n")}\n${marker}`;
}

/**
 * Render a packet for the director's prompt.
 *
 * A malformed or absent packet renders as the empty string, so the caller's
 * existing read commands stay the fallback and the prompt never throws.
 *
 * @param {unknown} packet
 * @returns {string}
 */
export function renderDecisionPacket(packet) {
  if (packet === null || typeof packet !== "object" || Array.isArray(packet)) return "";
  const round = intOrNull(packet.round);
  if (round === null) return "";
  const max = intOrNull(packet.max_rounds) ?? EVOLUTION_MAX_ROUNDS_DEFAULT;
  const slice = intOrNull(packet.slice_rounds) ?? EVOLUTION_SLICE_ROUNDS_DEFAULT;
  const checkpoint = intOrNull(packet.checkpoint_round);
  const lines = [
    `round ${round}/${max}, slice ${slice}, checkpoint round ${checkpoint === null ? "none" : checkpoint}`,
  ];

  const digest = digestOf(packet.digest);
  if (digest !== null) {
    const metric = digest.metric === null ? "" : `, metric ${digest.metric}`;
    const plan = digest.plan_hash === null ? "" : `, plan ${digest.plan_hash}`;
    lines.push(
      `digest: r${digest.round} ${digest.met} met / ${digest.partial} partial / ` +
        `${digest.not_met} not met${metric}${plan}`,
    );
    if (digest.must_fix.length > 0) lines.push(`must-fix: ${digest.must_fix.join(" | ")}`);
  }

  const increment = (Array.isArray(packet.increment) ? packet.increment : [])
    .filter((child) => child !== null && typeof child === "object" && nonEmpty(child.ref) !== null)
    .slice(0, DECISION_PACKET_REFS_MAX);
  if (increment.length > 0) {
    lines.push(
      `increment: ${increment
        .map((child) => `${child.ref} ${nonEmpty(child.status) ?? UNKNOWN_VALUE}`)
        .join(", ")}`,
    );
  }

  const planRefs = (Array.isArray(packet.plan_refs) ? packet.plan_refs : [])
    .map((ref) => nonEmpty(ref))
    .filter((ref) => ref !== null)
    .slice(0, DECISION_PACKET_REFS_MAX);
  if (planRefs.length > 0) lines.push(`previous plan: ${planRefs.join(", ")}`);

  const review = packet.last_review;
  if (review !== null && typeof review === "object") {
    const reviewRound = intOrNull(review.round);
    if (reviewRound !== null) {
      const verdict = nonEmpty(review.verdict) ?? UNKNOWN_VALUE;
      lines.push(`last review: r${reviewRound} ${verdict}`);
    }
  }

  return fit(lines, DECISION_PACKET_MAX_CHARS);
}
