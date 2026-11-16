/**
 * The board's SLA read — the six card/board rows of `docs/sla.md`, computed
 * from the board's own facts and the effective `TASKD_SLA_*` table.
 *
 * `GET /api/v1/sla` is the surface; `taskctl sla list|get` is the CLI face and
 * the loop's transport. The decision itself is `planSlaPatrol` (pure); this
 * module owns the reads it needs:
 *
 *   * the board snapshot — the set the six rows decide on, plus every card
 *     that can close a negative predicate (never a capped board page);
 *   * the comment trails the trail-derived rows read (bounded);
 *   * the effective configuration, re-read per call so a `.env` edit applies
 *     without restarting `taskd`.
 *
 * `inspector_liveness` is deliberately **not** computed here: it watches a
 * marker file on the loop's host, which the board cannot see. The loop adds it
 * from the `peer_*` values this response publishes.
 */

import { SLA_MECHANISM } from "../../foundation/constants.mjs";
import {
  DEFAULT_TRAIL_LIMIT,
  LEADER_LOOKBACK_DAYS,
  leaderAttributionWarning,
  planSlaPatrol,
  trailReadCandidates,
} from "../../foundation/sla-patrol.mjs";
import { commentToWire, taskToWire } from "../../foundation/wire.mjs";
import { acceptanceReady } from "./acceptance.mjs";

/** How many comments of one card a trail read asks for (the loop's old cap). */
const COMMENTS_PER_CARD = 200;
/** How many comment trails one pass may read. */
const MAX_TRAIL_CARDS = 2_000;
const MS_PER_DAY = 24 * 60 * 60 * 1_000;

/** @param {unknown} value @param {number} fallback @param {number} max */
function clampLimit(value, fallback, max) {
  if (!Number.isInteger(value)) return fallback;
  return Math.max(0, Math.min(value, max));
}

/**
 * One SLA read over the board.
 *
 * @param {object} ctx the command context
 * @param {{
 *   now?: string, periodSeconds?: number, leaderId?: string|null,
 *   card?: string|null, trailLimit?: number,
 * }} [input]
 * @returns {{
 *   generated_at: string, board_truncated: boolean, trails_truncated: boolean,
 *   config: object, alerts: object[], warnings: string[],
 * }}
 */
export function slaSnapshot(ctx, input = {}) {
  const now = typeof input.now === "string" ? input.now : ctx.now();
  const config = ctx.slaConfig();
  const periodSeconds = Number.isInteger(input.periodSeconds) && input.periodSeconds > 0
    ? input.periodSeconds
    : config.periodSeconds;
  const trailLimit = clampLimit(input.trailLimit, DEFAULT_TRAIL_LIMIT, MAX_TRAIL_CARDS);
  const single = typeof input.card === "string" && input.card.trim() !== "";
  const lookup = (kind, id) => ctx.repos.dictionary.getById(kind, id);
  const lookbackDays =
    Number.isFinite(config.leaderLookbackDays) && config.leaderLookbackDays >= 0
      ? config.leaderLookbackDays
      : LEADER_LOOKBACK_DAYS;
  // The one bounded part of the read: terminal history older than the leader
  // lookback can only lower `leader_stalled`'s confidence, never change the
  // in-window decision. An unreadable clock (`null`) opens the window to the
  // whole board instead — the fail-safe direction.
  const nowMs = Date.parse(now);
  const since = Number.isFinite(nowMs)
    ? new Date(nowMs - lookbackDays * MS_PER_DAY).toISOString()
    : null;

  // The read is the **set the six rows can decide on**, not a capped board
  // page. The negative predicates ("no fix card", "no review card") are
  // decidable because every card that could close them is in this set — all
  // bug-labelled cards and all review cards, whatever their status — and every
  // trigger lives on a non-terminal card, which the set holds in full. A cap
  // on this set could only reintroduce the truncation bug: there is no safe
  // order to cut it in, so the set is bounded by live work instead.
  let tasks;
  if (single) {
    tasks = [ctx.repos.tasks.requireAnyRef(input.card.trim())];
  } else {
    tasks = ctx.repos.tasks.listSlaSnapshot({ since });
  }

  const cards = tasks.map((task) =>
    taskToWire(task, { lookup, parentId: null, acceptanceReady: acceptanceReady(ctx, task) }),
  );
  /** identifier → the repository task whose comments the trail read needs. */
  const taskByIdentifier = new Map();
  for (let index = 0; index < cards.length; index += 1) {
    const id = String(cards[index].identifier ?? cards[index].id ?? "");
    if (id !== "" && !taskByIdentifier.has(id)) taskByIdentifier.set(id, tasks[index]);
  }

  // A single-card read always fetches the trail: the pre-emit re-check must be
  // able to see a gate that was answered regardless of elapsed time.
  const wanted = single
    ? cards.map((card) => String(card.identifier ?? card.id ?? "")).filter((id) => id !== "")
    : trailReadCandidates(cards, { now, periodSeconds, rows: config.rows });
  const selected = wanted.slice(0, trailLimit);
  const trails = {};
  for (const id of selected) {
    const task = taskByIdentifier.get(id);
    if (task === undefined) continue;
    // The detectors walk oldest-first, but the budget must hold the **newest**
    // comments: a long card's current question can be beyond the first 200.
    trails[id] = ctx.repos.comments
      .list({ taskId: task.id, limit: COMMENTS_PER_CARD, order: "desc" })
      .reverse()
      .map((comment) => commentToWire(comment, { lookup }));
  }

  const result = planSlaPatrol({
    cards,
    trails,
    now,
    periodSeconds,
    rows: config.rows,
    mechanism: SLA_MECHANISM,
    mechanismActor: null,
    leaderId: input.leaderId ?? null,
    // The same window the read used: its cutoff and `leader_stalled`'s
    // high/low boundary must be one fact.
    lookbackDays,
    trailsTruncated: wanted.length > selected.length,
    // The peer watchdog is the loop's local fact; the board never alarms on it.
    peerLastOkAt: null,
    peerRequired: false,
  });

  // The single-card surface answers "is this card's row still open?" — a
  // board-level row has no per-card answer and is filtered out.
  const alerts = single
    ? result.alerts.filter((alert) => alert.sla_row !== "leader_stalled")
    : result.alerts;

  const warning = leaderAttributionWarning(input.leaderId ?? null, cards, trails);
  return {
    generated_at: now,
    // The snapshot above is complete over the set the rows decide on, so this
    // board's read is never truncated. The field stays on the wire: it is part
    // of the loop's payload contract (`docs/sla.md` §9.2) and the peer's log
    // line, and a board that *did* truncate would still have to say so.
    board_truncated: false,
    trails_truncated: wanted.length > selected.length,
    config: { ...config, periodSeconds },
    alerts,
    warnings: warning === null ? [] : [warning],
  };
}
