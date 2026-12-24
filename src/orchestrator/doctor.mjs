#!/usr/bin/env node
/**
 * `taskctl doctor` — one read-only daily-inspection report.
 *
 * The loop's other read verbs each answer one question (`status`: is the process
 * up; `console`: what is waiting on a human). A human keeping a team alive has to
 * ask all of them, then read the log and the queue by hand. This verb asks them
 * together and adds the facts the answers do not carry: whether the patrol is
 * still *completing*, which cards are stuck, and which cards keep going round
 * the same loop (rework rounds, review reopens, dispatch retries, failed
 * subagents, landing conflicts the loop routed back as rework).
 *
 * **It is not a pass.** It claims nothing, dispatches nothing, starts no process,
 * writes no state and opens no logger — an inspection that changed the thing it
 * inspected would be worth nothing. Every existing judgement is reused, never
 * restated: the verdict is `probeSupervisor`, the judgement rows are the
 * patrol's own active-scope read, the summary is the board's aggregate read, a
 * terminal card is known only when a local file names it, the stale-heartbeat
 * line is `planPatrol`, and the review line is the workflow's `review_aging`
 * setting resolved once. The
 * `looping` section adds judgements no other pass owns, judged over the same
 * snapshot and the queue/ledger rows already read; the review-reopen bound is
 * mirrored from the workflow's own constant (the orchestrator may import only
 * `foundation`), never re-invented.
 *
 * Exit codes: 0 whenever a report was produced — a report that says "attention"
 * is a successful inspection. 2 on a usage error, 1 only when no report could be
 * built at all. Automation reads `attention` from `--json`; a non-zero code here
 * would make an unhealthy loop indistinguishable from a broken doctor.
 */

import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";

import { ROLE_LANE, TASK_KIND } from "../foundation/board-vocabulary.mjs";
import {
  HEARTBEAT_FRESH_MS,
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  ROUTE_UNASSIGNED_MS,
  UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { CLI_EXIT } from "../foundation/constants.mjs";
import {
  cycleVerdict,
  groupQueueRowsByCard,
  newestRow,
} from "../foundation/cycle-status.mjs";
import {
  EVOLUTION_HISTORY_LIMIT,
  evolutionFactsOf,
} from "../foundation/evolution-facts.mjs";
import { isEntryPoint } from "../foundation/entry-guard.mjs";
import { markerMatches } from "../foundation/handoff-round.mjs";
import {
  DEFAULT_CPU_PAUSE_PCT,
  DEFAULT_MAX_ORPHAN_RECOVERIES,
  DEFAULT_ORPHAN_IDLE_REAP_MS,
  LEDGER_STATUS,
  LONG_TURN_VISIBLE_MS,
  QUESTION_LANE_ROLE,
  QUEUE_FILES,
  QUEUE_KIND,
  QUEUE_STATUS,
  STALE_CLAIM_FALLBACK_MS,
  SUPERVISOR_VERDICT,
  statePathsForDir,
} from "../foundation/loop-state.mjs";
import {
  diskInspectionHints,
  evaluateDiskSpace,
  formatHostDiskSummary,
  resolveDiskWarnFreeGb,
  resolveDiskWatchPath,
  sampleDiskSpace,
} from "../foundation/host-disk.mjs";
import { resolveWakeTarget } from "../foundation/project-dir.mjs";
import { reviewIdentityOf } from "../foundation/review-identity.mjs";
import { isContainer } from "../foundation/task-kind.mjs";
import { PATROL_STALE_MS, planPatrol } from "../foundation/scheduling.mjs";
import {
  TERMINAL_STATUSES,
  blockedReasonOf,
  formatBlockedSummary,
  summarizeBlockedByReason,
} from "../foundation/sla-patrol.mjs";
import { dependencyNextAction, REVIEW_UNAPPLIED_MS } from "../foundation/stall-watch.mjs";
import {
  collectLocalBoardRefs,
  readBoard,
  readBoardCounts,
  readBoardRefs,
  readHandoffCards,
} from "./board.mjs";
import {
  DEFERRAL_THRESHOLD,
  readDeferralLedger,
} from "./deferrals.mjs";
import { DISPATCH_EXPLAIN_MAX_READS, explainDispatch, inspectRead } from "./dispatch-explain.mjs";
import {
  activeLandingHolds,
  landingHoldPath,
  readLandingHoldLedger,
} from "./landing-holds.mjs";
import { liveSubagents, readLedger } from "./ledger.mjs";
import { parseArgs, resolveLoopConfig } from "./options.mjs";
import {
  evaluateHeartbeatStale,
  latestActivityMs,
  readOrphanRecoveryLedger,
  summarizeOrphanRecoveryLedger,
} from "./orphan-recovery.mjs";
import { detectOrphanedChildren } from "./process-reaper.mjs";
import { readCards, readJsonFile } from "./queue.mjs";
import { inspectLiveWorkers, isProcessAlive, readPeerMarker } from "./runtime.mjs";
import { readWorkerSessions, workerRecordIsRunning } from "./worker-session.mjs";
import { probeSupervisor } from "./status.mjs";
import {
  isStaleWorkspaceRecord,
  laneBranch,
  readWorkspaceRegistry,
  registryPath,
  runGit,
} from "./workspace.mjs";

/** How many log lines the report carries, and how many bytes it will read for them. */
export const LOG_TAIL_LINES = 40;
export const LOG_TAIL_BYTES = 64 * 1024;
/**
 * How much of one line survives. The live log embeds whole assistant messages in
 * `msg="…"`, so an uncapped line turns a 40-line tail into pages of one report.
 */
export const LOG_TAIL_LINE_CHARS = 200;

/**
 * When a card is treated as going round in circles.
 *
 * Round 1 is the first delivery; every rejection, rework or audited reopen bumps
 * `delivery_round`, so 4 means the work came back three times. These are review
 * thresholds: `doctor` reports them, it never acts on them.
 */
export const LOOP_REWORK_ROUND_MIN = 4;
/**
 * The review-reopen bound, mirrored from `DEFAULT_REVIEW_REOPEN_MAX`
 * (`src/core/domain/workflow.mjs`) because the orchestrator may import only
 * `foundation` (`test/orchestrator/imports.test.mjs`). If that bound ever becomes
 * configurable (`resolveWorkflowConfig` does not expose it today), this must read
 * the same config instead of the default.
 */
export const LOOP_REVIEW_REOPEN_MIN = 2;
/** A review card's own round bumps by one per reopen — it leaves `in_review`. */
export const LOOP_REVIEW_ROUND_MIN = LOOP_REVIEW_REOPEN_MIN + 1;
/** Five handoffs for one card inside the queue's 24h retention. */
export const LOOP_DISPATCH_ROWS_MIN = 5;
/** Two handoffs that each exhausted their own attempt budget. */
export const LOOP_DISPATCH_FAILED_MIN = 2;
/** Three failed subagent rows for one card inside the ledger's 7-day retention. */
export const LOOP_SUBAGENT_FAILED_MIN = 3;
/**
 * Two landing conflicts on one card is a cycle, not the cost of a moving
 * integration branch: the loop routed the card back for a merge-resolution round
 * and it conflicted again.
 */
export const LOOP_LANDING_CONFLICT_MIN = 2;

/**
 * Bounds on the informational `runtime_tracked` probe: one `git ls-files` per
 * distinct project on the active board. Both caps are display bounds, not
 * policy — a project with more tracked runtime paths than this still gets a
 * count and the `capped` flag.
 */
export const RUNTIME_TRACKED_MAX_PROJECTS = 50;
export const RUNTIME_TRACKED_MAX_PATHS = 50;

/**
 * How long a delivered review verdict may sit unapplied before it is a finding.
 *
 * The loop applies a verdict on its next workflow pass (seconds), so this is not
 * the reviewer's clock: `review_aging`'s 60-minute default asks whether a
 * *silent* reviewer is stuck, while an `in_review` review card that already has
 * a report for its own round is a card whose outcome the loop has not written.
 * The incident behind this line (QT-0086) sat nine hours; 15 minutes separates
 * "the pass has not run yet" from "the pass cannot apply it".
 *
 * TP-0392 moved the number to `foundation/stall-watch.mjs` so the stall
 * watchdog and this inspection share one clock; the re-export keeps the
 * doctor's public surface (and its tests) unchanged.
 */
export { REVIEW_UNAPPLIED_MS };

/** Ledger statuses that mean the subagent did not finish its work. */
const LEDGER_FAILURE_STATUSES = new Set([
  LEDGER_STATUS.FAILED,
  LEDGER_STATUS.INTERRUPTED,
  LEDGER_STATUS.STALE,
]);

/** The peer-marker rule: a marker older than this many cadences means "stalled". */
const PEER_LIVENESS_K = 3;

export const USAGE = `Usage: taskctl doctor [--state <path>] [--log <path>] [--config <path>]

One read-only inspection: the supervisor verdict, the resolved scan set, the
patrol's last-successful-run marker, the tail of the loop log, the dispatch queue
and the subagent ledger, the cards that look stuck, why nothing is dispatchable
(the root cards holding the todo work), the review reports delivered but never
applied, the cards that keep looping (rework rounds, review reopens, dispatch
retries, failed subagents), and the acceptances held on a dirty project checkout
(\`landing_blocked\`).

It writes nothing, claims nothing and starts no process. The exit code is 0
whenever a report was produced; read \`attention\` from --json.`;

// ---------------------------------------------------------------------------
// The log tail — a bounded read of a file that rotates under us
// ---------------------------------------------------------------------------

/**
 * The last `maxBytes` of a file, or `null` when it is not there.
 *
 * A start offset inside the file almost always lands mid-line; that partial line
 * is dropped so the report never shows a fragment as if it were a log entry.
 */
function readTailBytes(file, maxBytes) {
  let fd;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    return { error: error.message };
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length === 0) return { text: "", truncated: false };
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
    const text = buffer.toString("utf8");
    if (start === 0) return { text, truncated: false };
    const firstBreak = text.indexOf("\n");
    return {
      text: firstBreak === -1 ? "" : text.slice(firstBreak + 1),
      truncated: true,
    };
  } finally {
    closeSync(fd);
  }
}

function splitLines(text) {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** One line, capped. The report keeps the logfmt prefix, which is the readable half. */
function capLine(line) {
  return line.length > LOG_TAIL_LINE_CHARS ? `${line.slice(0, LOG_TAIL_LINE_CHARS)}…` : line;
}

/** A record's free text, folded onto one line and capped for the human page. */
function oneLine(value) {
  if (typeof value !== "string" || value.trim() === "") return "";
  return capLine(value.replace(/\s+/g, " ").trim());
}

/**
 * The live log's tail, with the rotated generation used only when the live file
 * is missing or too short — enough to fill `LOG_TAIL_LINES` without reading two
 * files' worth of bytes.
 */
function logTail(path) {
  const base = { path: path ?? null, lines: [], truncated: false, missing: false, error: null };
  if (typeof path !== "string" || path === "") {
    return { ...base, source: "missing", missing: true };
  }

  const live = readTailBytes(path, LOG_TAIL_BYTES);
  if (live !== null && live.error !== undefined) {
    return { ...base, source: "live", error: live.error };
  }
  if (live !== null) {
    const lines = splitLines(live.text);
    let truncated = live.truncated || lines.length > LOG_TAIL_LINES;
    let tail = lines.slice(-LOG_TAIL_LINES);
    let source = "live";
    if (lines.length < LOG_TAIL_LINES) {
      const rotated = readTailBytes(`${path}.1`, LOG_TAIL_BYTES);
      if (rotated !== null && rotated.error === undefined) {
        const older = splitLines(rotated.text);
        truncated = truncated || rotated.truncated || older.length > LOG_TAIL_LINES - lines.length;
        tail = [...older.slice(-(LOG_TAIL_LINES - lines.length)), ...tail];
      }
    }
    return { ...base, source, lines: tail.map(capLine), truncated };
  }

  const rotated = readTailBytes(`${path}.1`, LOG_TAIL_BYTES);
  if (rotated !== null && rotated.error !== undefined) {
    return { ...base, source: "rotated", error: rotated.error };
  }
  if (rotated !== null) {
    const lines = splitLines(rotated.text);
    return {
      ...base,
      source: "rotated",
      lines: lines.slice(-LOG_TAIL_LINES).map(capLine),
      truncated: rotated.truncated || lines.length > LOG_TAIL_LINES,
    };
  }
  return { ...base, source: "missing", missing: true };
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/** Newest first, with an unreadable age last — the order a human triages in. */
/** One `git` read against a checkout: its stdout, or `null` when git cannot say. */
function gitRead(git, dir, args) {
  const read = git("git", ["-C", String(dir), ...args]);
  if (read === null || read.status !== 0) return null;
  return String(read.stdout ?? "");
}

/** `git worktree list --porcelain` → `[{path, branch}]`; a detached head has no branch. */
function parseWorktrees(text) {
  const rows = [];
  let current = null;
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trimEnd();
    if (line.startsWith("worktree ")) {
      if (current !== null) rows.push(current);
      current = { path: line.slice("worktree ".length), branch: null };
      continue;
    }
    if (current !== null && line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    }
  }
  if (current !== null) rows.push(current);
  return rows;
}

/** `git branch --no-merged` → the set of branch names that are not in HEAD. */
function parseUnmerged(text) {
  return new Set(
    String(text ?? "")
      .split("\n")
      .map((line) => line.replace(/^[*+ ]+/, "").trim())
      .filter((line) => line !== ""),
  );
}

function byAgeDesc(left, right) {
  const a = left.age_ms ?? -1;
  const b = right.age_ms ?? -1;
  if (a !== b) return b - a;
  return String(left.ref ?? "").localeCompare(String(right.ref ?? ""));
}

function countStatuses(rows) {
  const counts = {};
  for (const row of rows) {
    const status = String(row?.status ?? UNKNOWN_VALUE);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// The looping judgements — pure, over rows the report already read
// ---------------------------------------------------------------------------

/** A non-negative integer, or a digit-only string, else 0. */
function intOrZero(value) {
  if (Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return 0;
}

/** A handoff row's attempt counter, tolerating a missing or malformed value. */
function attemptsOf(row) {
  const value = Number(row?.attempts ?? 0);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/** The card a queue/ledger row belongs to, or `null` when it names none. */
function refOf(row) {
  const value = typeof row?.card === "string" ? row.card.trim() : "";
  return value === "" ? null : value;
}

/** Does the board snapshot know this card is finished? Unknown stays unfiltered. */
function knownTerminal(ref, boardByRef) {
  const status = boardByRef.get(ref)?.status;
  return typeof status === "string" && TERMINAL_STATUSES.includes(status);
}

/** `age_ms` for a card's current status, or `null` when the timestamp is unreadable. */
function ageSince(since, nowMs) {
  const at = since === null || since === undefined ? Number.NaN : Date.parse(String(since));
  return Number.isFinite(at) ? Math.max(0, nowMs - at) : null;
}

/**
 * The two board-side loop findings: a card whose work keeps coming back, and a
 * review card the loop keeps re-dispatching.
 *
 * `byId` resolves a review card's structural `review_of_id` to its original's
 * identifier; the list projection does not pass one, so `review_of` alone falls
 * back to the `meta.review_of` mirror and a column-only review card reads `null`.
 */
function boardLoopFindings(tasks, byId, nowMs) {
  const rework = [];
  const reviews = [];
  for (const task of tasks) {
    const ref = typeof task?.identifier === "string" ? task.identifier : "";
    if (ref === "") continue;
    if (TERMINAL_STATUSES.includes(String(task?.status ?? ""))) continue;
    const identity = reviewIdentityOf(task, { byId });
    const since = task.status_changed_at ?? task.created_at ?? null;
    if (identity.isReview) {
      const retries = intOrZero(task?.meta?.review_retry);
      if (retries < LOOP_REVIEW_REOPEN_MIN && identity.ownRound < LOOP_REVIEW_ROUND_MIN) continue;
      reviews.push({
        ref,
        title: task.title ?? null,
        original: identity.originalRef ?? task.review_of ?? null,
        retries,
        own_round: identity.ownRound,
        audited_round: identity.auditedRound,
        status: task.status ?? null,
        since,
        age_ms: ageSince(since, nowMs),
      });
      continue;
    }
    if (identity.ownRound < LOOP_REWORK_ROUND_MIN) continue;
    rework.push({
      ref,
      title: task.title ?? null,
      kind: task.kind ?? null,
      round: identity.ownRound,
      status: task.status ?? null,
      since,
      age_ms: ageSince(since, nowMs),
    });
  }
  rework.sort((left, right) => right.round - left.round || left.ref.localeCompare(right.ref));
  reviews.sort(
    (left, right) =>
      right.retries - left.retries ||
      right.own_round - left.own_round ||
      left.ref.localeCompare(right.ref),
  );
  return { rework_rounds: rework, review_reopens: reviews };
}

/**
 * Handoff rows that keep failing for one card.
 *
 * Question-lane rows are keyed by the question, not by the card's dispatch, so
 * they are excluded here; they are still counted by the aggregate `queue.failed`.
 * Rows the board knows belong to a finished card are history, not a live loop.
 */
function queueLoopFindings(rows, boardByRef) {
  const groups = new Map();
  for (const row of rows) {
    if (String(row?.queue_kind ?? QUEUE_KIND.HANDOFF) === QUEUE_KIND.QUESTION) continue;
    const ref = refOf(row);
    if (ref === null || knownTerminal(ref, boardByRef)) continue;
    if (!groups.has(ref)) groups.set(ref, []);
    groups.get(ref).push(row);
  }
  const findings = [];
  for (const [ref, group] of groups) {
    const failedRows = group.filter((row) => String(row?.status ?? "") === QUEUE_STATUS.FAILED);
    if (group.length < LOOP_DISPATCH_ROWS_MIN && failedRows.length < LOOP_DISPATCH_FAILED_MIN) {
      continue;
    }
    const board = boardByRef.get(ref) ?? null;
    findings.push({
      ref,
      title: board?.title ?? null,
      status: board?.status ?? null,
      rows: group.length,
      failed: failedRows.length,
      // The row arrays are append-ordered (`enqueueCard`) and pruned in place, so
      // the last entry is the newest handoff and the last failed entry the newest
      // failure.
      last_status: group.at(-1)?.status ?? null,
      max_attempts: Math.max(...group.map(attemptsOf)),
      last_error: failedRows.at(-1)?.lastError ?? null,
      failure_reason: failedRows.at(-1)?.failure_reason ?? null,
    });
  }
  findings.sort(
    (left, right) =>
      right.failed - left.failed ||
      right.rows - left.rows ||
      right.max_attempts - left.max_attempts ||
      left.ref.localeCompare(right.ref),
  );
  return findings;
}

/**
 * Cards whose admission keeps failing.
 *
 * The ledger is the only durable record of an admission failure: a deferred card
 * is never enqueued, so the queue's attempt counters never see it. An unknown
 * card (a truncated board) stays unfiltered, like the other local halves.
 */
function deferralLoopFindings(rows, boardByRef, nowMs) {
  const findings = [];
  for (const entry of rows) {
    const ref = String(entry?.identifier ?? "").trim();
    if (ref === "") continue;
    if (knownTerminal(ref, boardByRef)) continue;
    const count = Number(entry?.count ?? 0);
    if (!Number.isFinite(count) || count < DEFERRAL_THRESHOLD) continue;
    const board = boardByRef.get(ref) ?? null;
    findings.push({
      ref,
      title: board?.title ?? null,
      status: board?.status ?? null,
      round: entry.round ?? null,
      count,
      code: typeof entry.code === "string" ? entry.code : null,
      reason: typeof entry.reason === "string" ? entry.reason : null,
      first_at: entry.first_at ?? null,
      last_at: entry.last_at ?? null,
      age_ms: ageSince(entry.first_at ?? null, nowMs),
    });
  }
  findings.sort(
    (left, right) => right.count - left.count || left.ref.localeCompare(right.ref),
  );
  return findings;
}

/**
 * Failed subagent rows that keep accumulating for one card.
 *
 * Question-role rows are deliberately included: a subagent that cannot start for
 * the same card is the same loop whatever lane asked for it.
 */
function ledgerLoopFindings(rows, boardByRef) {
  const groups = new Map();
  for (const row of rows) {
    if (!LEDGER_FAILURE_STATUSES.has(String(row?.status ?? ""))) continue;
    const ref = refOf(row);
    if (ref === null || knownTerminal(ref, boardByRef)) continue;
    if (!groups.has(ref)) groups.set(ref, []);
    groups.get(ref).push(row);
  }
  const findings = [];
  for (const [ref, group] of groups) {
    if (group.length < LOOP_SUBAGENT_FAILED_MIN) continue;
    const statuses = { failed: 0, interrupted: 0, stale: 0 };
    let newest = null;
    let newestAt = Number.NEGATIVE_INFINITY;
    for (const row of group) {
      statuses[String(row.status)] += 1;
      const at = Date.parse(String(row?.lastSeenAt ?? row?.startedAt ?? ""));
      if (Number.isFinite(at) && at > newestAt) {
        newest = row;
        newestAt = at;
      }
    }
    const board = boardByRef.get(ref) ?? null;
    findings.push({
      ref,
      title: board?.title ?? null,
      status: board?.status ?? null,
      failures: group.length,
      statuses,
      last_result: newest?.lastResult ?? null,
      last_seen_at: newest?.lastSeenAt ?? newest?.startedAt ?? null,
    });
  }
  findings.sort(
    (left, right) => right.failures - left.failures || left.ref.localeCompare(right.ref),
  );
  return findings;
}

/**
 * Landing conflicts the loop routed back as rework.
 *
 * The workflow ledger holds one key per conflict **round**
 * (`landing_conflict|<action>|<ref>|r<round>`), and each one became a fresh
 * delivery round on the board. One conflict is the cost of a moving integration
 * branch; two on the same card is a cycle — the row makes it visible before the
 * rework cap parks the card. A card the board knows is finished is history.
 */
function landingLoopFindings(seen, boardByRef, nowMs) {
  const groups = new Map();
  for (const [key, entry] of Object.entries(seen ?? {})) {
    const parts = String(key).split("|");
    if (parts.length !== 4 || parts[0] !== "landing_conflict") continue;
    const ref = parts[2].trim();
    const roundMatch = /^r(\d+)$/.exec(parts[3].trim());
    if (ref === "" || roundMatch === null) continue;
    if (knownTerminal(ref, boardByRef)) continue;
    if (!groups.has(ref)) groups.set(ref, []);
    const firstSeen = typeof entry?.first_seen === "string" ? entry.first_seen : null;
    groups.get(ref).push({
      round: Number(roundMatch[1]),
      first_seen: firstSeen,
      last_seen: typeof entry?.last_seen === "string" ? entry.last_seen : firstSeen,
    });
  }
  const findings = [];
  for (const [ref, group] of groups) {
    const rounds = [...new Set(group.map((row) => row.round))].sort((left, right) => left - right);
    if (rounds.length < LOOP_LANDING_CONFLICT_MIN) continue;
    const firstAt = group.map((row) => row.first_seen).filter(Boolean).sort()[0] ?? null;
    const lastAt = group.map((row) => row.last_seen).filter(Boolean).sort().at(-1) ?? null;
    const board = boardByRef.get(ref) ?? null;
    findings.push({
      ref,
      title: board?.title ?? null,
      status: board?.status ?? null,
      conflicts: rounds.length,
      rounds,
      last_round: rounds.at(-1),
      first_at: firstAt,
      last_at: lastAt,
      age_ms: ageSince(firstAt, nowMs),
    });
  }
  findings.sort(
    (left, right) => right.conflicts - left.conflicts || left.ref.localeCompare(right.ref),
  );
  return findings;
}

function patrolReport(opts, nowMs) {
  const markerPath = opts.slaLastOk ?? null;
  const marker = readPeerMarker(markerPath);
  if (marker === null) {
    return { marker: markerPath, last_ok: null, age_ms: null, cadence_min: null, overdue: null };
  }
  const at = Date.parse(marker.lastOk);
  const ageMs = Number.isFinite(at) ? Math.max(0, nowMs - at) : null;
  const cadenceMin = marker.periodMinutes;
  // No cadence, no threshold: the marker declares its own period, and inventing
  // one here would make an unconfigured deployment look permanently late.
  const overdue =
    ageMs === null || cadenceMin === null
      ? null
      : ageMs > PEER_LIVENESS_K * cadenceMin * 60_000;
  return {
    marker: markerPath,
    last_ok: marker.lastOk,
    age_ms: ageMs,
    cadence_min: cadenceMin,
    overdue,
  };
}

/**
 * Build the report. Exported so the CLI and the tests drive it without a process.
 *
 * @param {object} opts the loop's parsed options
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{run?: Function, isAlive?: Function, now?: Function, git?: Function}} [deps]
 */
/**
 * The newest report an evolution's independent review wrote, or `null`.
 *
 * The review list is the board's `--review-of` read; the report is the review
 * card's own item read (`issue get`). Two calls, both read-only, both bounded
 * by the route (20 reviews) and by the report store. A failure is recorded in
 * the caller's `errors` and answered with `null` — an unreadable evaluation is
 * unknown, not "no unmet criteria".
 *
 * @param {{opts: object, ref: string, errors: string[]}} input
 * @returns {object|null}
 */
function readNewestEvolutionReport({ opts, ref, errors }) {
  const listed = inspectRead(opts, ["issue", "list", "--review-of", ref, "--limit", "20"]);
  if (!listed.ok) {
    errors.push(`evolutions: ${ref}: reviews unreadable: ${listed.error}`);
    return null;
  }
  const reviews = (Array.isArray(listed.data?.tasks) ? listed.data.tasks : [])
    .map((task) => ({ task, identity: reviewIdentityOf(task) }))
    .filter((entry) => entry.identity.isReview && entry.identity.auditedRound !== null);
  if (reviews.length === 0) return null;
  // The round is the audit identity; `created_at` only breaks a tie the board
  // should not produce (one review per round).
  reviews.sort(
    (left, right) =>
      right.identity.auditedRound - left.identity.auditedRound ||
      String(right.task.created_at ?? "").localeCompare(String(left.task.created_at ?? "")),
  );
  const newest = reviews[0];
  const reviewRef = String(newest.task.identifier ?? "");
  if (reviewRef === "") return null;
  // TP-0475 — the item read carries the review card's reports and its (capped)
  // comment trail; the report list needs no cap of its own.
  const read = inspectRead(opts, ["issue", "get", reviewRef, "--json"]);
  if (!read.ok) {
    errors.push(`evolutions: ${ref}: review ${reviewRef} unreadable: ${read.error}`);
    return null;
  }
  const reports = Array.isArray(read.data?.reports) ? read.data.reports : [];
  const own = reports.filter((report) => Number(report?.round) === newest.identity.auditedRound);
  const pool = [...(own.length > 0 ? own : reports)].sort(
    (left, right) =>
      Number(right?.round ?? 0) - Number(left?.round ?? 0) ||
      String(right?.created_at ?? "").localeCompare(String(left?.created_at ?? "")),
  );
  return pool[0] ?? null;
}

export function doctorReport(opts, env = process.env, deps = {}) {
  const now = deps.now ?? Date.now;
  const nowMs = now();
  const git = deps.git ?? runGit;
  const errors = [];
  const skipped = [];

  // 1. The supervisor, and the scan set it resolved. A probe failure must not
  // stop the report: the local files are still worth reading.
  let supervisor = null;
  try {
    supervisor = probeSupervisor(opts, { ...deps, env: deps.env ?? env });
  } catch (error) {
    errors.push(`supervisor: ${error.message}`);
  }

  // TP-0826 — expose host resource state (CPU + read-only disk watermark) at
  // the top level of `doctor --json` alongside `supervisor.host`. If the
  // supervisor probe failed above, sample host disk directly so low-disk
  // conditions remain visible.
  const host =
    supervisor?.host && typeof supervisor.host === "object"
      ? supervisor.host
      : (() => {
          const warnFreeGb = resolveDiskWarnFreeGb(opts.diskWarnFreeGb);
          const target = resolveDiskWatchPath(opts, deps.env ?? env, deps);
          const reading =
            deps.disk !== undefined
              ? deps.disk
              : sampleDiskSpace(target, { statfs: deps.statfs, exists: deps.exists });
          return {
            cpu_pct: null,
            cpu_pause_pct: Number(opts.cpuPausePct ?? DEFAULT_CPU_PAUSE_PCT),
            cpu_paused: false,
            ...evaluateDiskSpace(reading, warnFreeGb),
          };
        })();

  // The scan set is discovered roles plus the reviewer. A writer identity is not
  // a claim identity, so `--agent` never stands in for it; when nothing is
  // discovered the report says so, which is itself the finding.
  const agents = Array.isArray(supervisor?.agents) ? supervisor.agents : [];

  // 2. The patrol's own marker: a loop whose process is up but whose patrol no
  // longer completes looks healthy on `status` alone.
  let patrol = { marker: null, last_ok: null, age_ms: null, cadence_min: null, overdue: null };
  try {
    patrol = patrolReport(opts, nowMs);
  } catch (error) {
    errors.push(`patrol: ${error.message}`);
  }

  // 3. Three scoped board reads, none of them a page of board history.
  //
  //   * the active scope — the only cards the judgements below can act on
  //     ("stuck" means the same thing here as it does to the pass that acts);
  //   * the aggregate — the board's real size and per-status counts, so the
  //     summary is not the size of whichever page this inspection happened to
  //     receive;
  //   * one batched read of the refs the loop's own files name — `knownTerminal`
  //     answers whether a queue/ledger/deferral row belongs to a finished card.
  //
  // The state directory is read here, once, for both the refs and the local
  // sections below.
  const stateDir = dirname(String(opts.state));
  let tasks = [];
  let namedTasks = [];
  let handoffTasks = [];
  const board = {
    total: 0,
    active_total: 0,
    read: 0,
    truncated: false,
    counts: {},
    error: null,
    counts_error: null,
    refs_error: null,
    code: null,
  };
  const boardReadOpts = {
    ...opts,
    // The read is attributed to the loop's own writer identity, never to a
    // discovered role the loop merely scans for.
    agents: Array.isArray(opts.agents) && opts.agents.length > 0 ? [...opts.agents] : ["agent"],
    // An inspection must never start a board as a side effect.
    cliEnv: { ...(opts.cliEnv ?? {}), TASKD_NO_AUTOSTART: "1" },
  };
  try {
    const read = readBoard(boardReadOpts, () => {});
    if (!read.ok) {
      board.error = read.error ?? "board read failed";
      // A failure that names its class (ENOBUFS, ETIMEDOUT) is what a human
      // needs to tell a board that is down from one that outgrew the buffer.
      board.code = typeof read.code === "string" ? read.code : null;
      errors.push(`board: ${board.error}`);
    } else {
      tasks = Array.isArray(read.data?.tasks) ? read.data.tasks : [];
      board.read = tasks.length;
      board.truncated = read.truncated === true;
      // The active read's own `total` is exactly what the aggregate read calls
      // `active_total`. Keeping it means a failed aggregate still prints a real
      // denominator ("3 of 4"), never "3 of 0"; a successful one overwrites it.
      board.active_total = Number.isFinite(read.total) ? read.total : tasks.length;
    }
  } catch (error) {
    board.error = error.message;
    errors.push(`board: ${error.message}`);
  }

  if (board.error === null) {
    try {
      const summary = readBoardCounts(boardReadOpts, () => {});
      if (summary.ok) {
        board.total = summary.total ?? tasks.length;
        board.active_total = summary.active_total ?? board.active_total;
        board.counts = summary.counts;
      } else {
        board.counts_error = summary.error;
        errors.push(`board: counts unreadable: ${summary.error}`);
      }
    } catch (error) {
      board.counts_error = error.message;
      errors.push(`board: counts unreadable: ${error.message}`);
    }

    // The local files name the refs; a live review card's mirror adds its
    // original, so `reviewIdentityOf` still resolves a review of a done card.
    const refs = collectLocalBoardRefs(
      stateDir,
      tasks.map((task) => reviewIdentityOf(task).originalRef).filter((ref) => typeof ref === "string"),
    );
    try {
      const named = readBoardRefs(boardReadOpts, refs, () => {});
      if (named.ok) namedTasks = named.tasks;
      else {
        board.refs_error = named.error;
        errors.push(`board: named refs unreadable: ${named.error}`);
      }
    } catch (error) {
      board.refs_error = error.message;
      errors.push(`board: named refs unreadable: ${error.message}`);
    }

    try {
      const handoff = readHandoffCards(boardReadOpts, () => {});
      if (handoff.ok) handoffTasks = handoff.tasks;
      else errors.push(`board: handoff cards unreadable: ${handoff.error}`);
    } catch (error) {
      errors.push(`board: handoff cards unreadable: ${error.message}`);
    }
  }

  // One projection of the snapshot, shared by the stuck and looping judgements:
  // the active rows plus every card a local file named. A named row is terminal
  // in practice (that is why the file still matters); an unknown card stays
  // unfiltered, the conservative direction for every local half.
  const projected = [...namedTasks, ...tasks];
  const boardByRef = new Map(
    projected.filter((task) => task?.identifier !== undefined).map((task) => [task.identifier, task]),
  );
  const byId = new Map(
    projected.filter((task) => task?.id !== undefined).map((task) => [task.id, task.identifier]),
  );

  // 4a. Why the poll has nothing to dispatch, and whether a delivered review
  // verdict is sitting unapplied. Both are read-only judgements over the same
  // snapshot; the dependency walk runs only when the poll's own candidate read
  // is zero. The loop's config is resolved once so the read asks the same
  // quality the poll asks (`claim_unassigned` / `recover_stale`).
  const emptyDispatch = (reason) => ({
    checked: false,
    agents: [...agents],
    candidates: null,
    todo: 0,
    explained: false,
    ready: null,
    blocked: [],
    roots: [],
    truncated: false,
    reason,
  });
  let dispatch = emptyDispatch("board-read-failed");
  let loopConfig = { claimUnassigned: true, recoverStale: false };
  if (board.error === null) {
    try {
      loopConfig = resolveLoopConfig(opts, env).config;
    } catch (error) {
      errors.push(`config: ${error.message}`);
    }
    const explained = explainDispatch({
      opts,
      agents,
      tasks,
      claimUnassigned: loopConfig.claimUnassigned,
      recoverStale: loopConfig.recoverStale,
    });
    for (const message of explained.errors) errors.push(message);
    // The section keeps its stable fields; the read failures are the report's
    // own `errors` list, where every other failed read already goes.
    dispatch = { ...explained };
    delete dispatch.errors;
  }

  // A verdict is applied on the loop's next workflow pass. A review card still
  // `in_review` past the bound with a report for its OWN delivery round is a
  // verdict that was delivered and never written — the card the review was for
  // has not moved and the review card has not been closed or re-dispatched.
  const reviewUnapplied = { cards: [], total: 0 };
  if (board.error === null) {
    for (const task of tasks) {
      const identity = reviewIdentityOf(task, { byId });
      if (!identity.isReview) continue;
      if (String(task?.status ?? "") !== STATUS_IN_REVIEW) continue;
      if (task?.report_latest_id === null || task?.report_latest_id === undefined) continue;
      const ref = String(task?.identifier ?? "");
      if (ref === "") continue;
      const since = task.status_changed_at ?? task.created_at ?? null;
      const ageMs = ageSince(since, nowMs);
      if (ageMs === null || ageMs < REVIEW_UNAPPLIED_MS) continue;
      const read = inspectRead(opts, ["report", "list", ref]);
      if (!read.ok) {
        errors.push(`review_unapplied: ${ref}: ${read.error}`);
        continue;
      }
      const round = Number(task.delivery_round ?? 1);
      const reports = Array.isArray(read.data?.reports) ? read.data.reports : [];
      // A report from an earlier own-round is history: reopening the review card
      // bumps its delivery round, and the fresh round has no verdict yet.
      if (!reports.some((report) => Number(report?.round) === round)) continue;
      const original =
        identity.originalRef ??
        (typeof task.review_of === "string" && task.review_of !== "" ? task.review_of : null);
      reviewUnapplied.cards.push({
        ref,
        title: task.title ?? null,
        round,
        original,
        original_status: original === null ? null : (boardByRef.get(original)?.status ?? null),
        since,
        age_ms: ageMs,
        threshold_ms: REVIEW_UNAPPLIED_MS,
      });
    }
    reviewUnapplied.cards.sort(byAgeDesc);
  }
  reviewUnapplied.total = reviewUnapplied.cards.length;

  // 4. The log.
  let log;
  try {
    log = logTail(opts.log);
    if (log.error !== null) errors.push(`log: ${log.error}`);
  } catch (error) {
    log = { path: opts.log ?? null, source: "missing", lines: [], truncated: false, missing: true, error: error.message };
    errors.push(`log: ${error.message}`);
  }

  // 5. The queue and the subagent ledger, both beside the worker registry.
  let queueRows = [];
  let ledgerRows = [];
  const queue = {
    file: join(stateDir, QUEUE_FILES.cards),
    depth: 0,
    pending: 0,
    processing: 0,
    done: 0,
    failed: 0,
    dispatched: 0,
    // TP-0125 — a claim-cycle exit the loop acted on. It is terminal, but an
    // operator needs to see how often turns are stopped this way.
    interrupted: 0,
    total: 0,
    error: null,
  };
  try {
    const read = readCards(stateDir);
    if (read.error !== null) {
      queue.error = read.error;
      errors.push(`queue: ${read.error}`);
    }
    const cards = Array.isArray(read.value?.cards) ? read.value.cards : [];
    queueRows = cards;
    queue.total = cards.length;
    queue.pending = cards.filter((card) => card?.status === QUEUE_STATUS.PENDING).length;
    queue.processing = cards.filter((card) => card?.status === QUEUE_STATUS.PROCESSING).length;
    queue.done = cards.filter((card) => card?.status === QUEUE_STATUS.DONE).length;
    queue.failed = cards.filter((card) => card?.status === QUEUE_STATUS.FAILED).length;
    queue.dispatched = cards.filter((card) => card?.status === QUEUE_STATUS.DISPATCHED).length;
    queue.interrupted = cards.filter((card) => card?.status === QUEUE_STATUS.INTERRUPTED).length;
    queue.depth = queue.pending + queue.processing;
  } catch (error) {
    queue.error = error.message;
    errors.push(`queue: ${error.message}`);
  }

  // 5a. Turns that have been running longer than the display threshold. A turn
  // has no wall-clock bound (ADR 0039), so nothing is stopped; this row is the
  // one way a human sees "alive but not working". `claimedAt` is the claim's
  // start, written just before the send; `worker_key` names the session the
  // human would look at. Display only: the doctor never moves a card, kills a
  // turn or writes a heartbeat.
  const longTurns = { threshold_ms: LONG_TURN_VISIBLE_MS, rows: [], total: 0 };
  for (const row of queueRows) {
    if (String(row?.status ?? "") !== QUEUE_STATUS.PROCESSING) continue;
    const at = Date.parse(String(row?.claimedAt ?? ""));
    if (!Number.isFinite(at)) continue;
    const ageMs = Math.max(0, nowMs - at);
    if (ageMs < LONG_TURN_VISIBLE_MS) continue;
    longTurns.rows.push({
      ref: row?.card ?? null,
      worker_key: typeof row?.worker_key === "string" ? row.worker_key : null,
      role: row?.role ?? null,
      queue_kind: row?.queue_kind ?? QUEUE_KIND.HANDOFF,
      turn_started_at: row?.claimedAt ?? null,
      age_ms: ageMs,
    });
  }
  longTurns.total = longTurns.rows.length;
  longTurns.rows.sort((a, b) => b.age_ms - a.age_ms);

  // 5b. The settled ladder: one verdict per card the queue knows, from the rows
  // and the board snapshot read above. Observe-only — the doctor names the level
  // and nothing dispatches on it. A card with no row cannot be judged here; the
  // board sections above already own "stuck" and "undispatched".
  const cycles = { terminal: 0, settled: 0, needs_human: 0, in_flight: 0, by_ref: {} };
  for (const [ref, rows] of groupQueueRowsByCard(queueRows)) {
    const row = newestRow(rows);
    const verdict = cycleVerdict({
      cardStatus: boardByRef.get(ref)?.status ?? null,
      rowStatus: row?.status ?? null,
      attempts: row?.attempts ?? 0,
      recoveries: row?.recoveries ?? 0,
      retryAt: row?.retry_at ?? null,
      now: nowMs,
    });
    cycles[verdict.level] += 1;
    cycles.by_ref[ref] = verdict;
  }

  const subagents = {
    file: join(stateDir, QUEUE_FILES.ledger),
    live: 0,
    total: 0,
    by_status: {},
    error: null,
  };
  try {
    const read = readLedger(stateDir);
    if (read.error !== null) {
      subagents.error = read.error;
      errors.push(`subagents: ${read.error}`);
    }
    const rows = Array.isArray(read.value?.subagents) ? read.value.subagents : [];
    ledgerRows = rows;
    subagents.total = rows.length;
    subagents.live = liveSubagents(read.value).length;
    subagents.by_status = countStatuses(rows);
  } catch (error) {
    subagents.error = error.message;
    errors.push(`subagents: ${error.message}`);
  }

  // 6. The cards that look stuck, judged by the rule that already owns that
  // judgement: the patrol's stale-heartbeat plan. `in_review` is reported as a
  // fact, not a judgement — `review_aging` belongs to the workflow pass and
  // applies to *review* cards that are **not** in_review (`docs/lifecycle.md`).
  // Applying it here would call every delivery waiting for acceptance "aged".
  const stuck = { in_progress: [], total: 0 };
  const waiting = { in_review: [], total: 0 };
  if (board.error === null) {
    stuck.in_progress = planPatrol({ tasks, now: nowMs })
      .map((alert) => ({
        ref: alert.identifier,
        title: boardByRef.get(alert.identifier)?.title ?? null,
        agent: alert.agent ?? null,
        reason: alert.type,
        detail: alert.type === "heartbeat-unreadable" ? (alert.reason ?? null) : null,
        heartbeat_at: alert.heartbeatAt ?? null,
        age_ms: alert.ageMs ?? null,
        threshold_ms: alert.type === "stale" ? PATROL_STALE_MS : null,
      }))
      .sort(byAgeDesc);

    waiting.in_review = tasks
      .filter((task) => task?.status === STATUS_IN_REVIEW)
      .map((task) => {
        const since = task.status_changed_at ?? task.created_at ?? null;
        const at = since === null || since === undefined ? Number.NaN : Date.parse(since);
        return {
          ref: task.identifier,
          title: task.title ?? null,
          since: since ?? null,
          age_ms: Number.isFinite(at) ? Math.max(0, nowMs - at) : null,
          review: reviewIdentityOf(task).isReview,
        };
      })
      .sort(byAgeDesc);
  }
  stuck.total = stuck.in_progress.length;
  waiting.total = waiting.in_review.length;

  // 6b. The stall watchdog's active records. The loop is the one writer (the
  // patrol persists them and mirrors the marker to `meta.stall`); this
  // inspection reads the same projection the drawer does, so "the card says it
  // is stalled" and "doctor says it is stalled" cannot disagree.
  //
  // TP-0859: if a `todo` card still carries a stale `unknown_stall` marker from
  // before the next patrol tick while `dispatch.blocked` already proves open
  // dependency roots, upgrade the displayed record to `dependency_stall` with
  // actionable blocker advice so `doctor` never tells the operator to check its
  // assignee on a dependency deadlock.
  const blockedRootsByRef = new Map(
    (Array.isArray(dispatch.blocked) ? dispatch.blocked : []).map((row) => [
      row.ref,
      Array.isArray(row.roots) ? row.roots : [],
    ]),
  );
  const stalls = { cards: [], total: 0 };
  if (board.error === null) {
    for (const task of tasks) {
      const stall = task?.stall;
      if (stall === null || stall === undefined) continue;
      const since = stall.since ?? task.status_changed_at ?? null;
      const at = typeof since === "string" ? Date.parse(since) : Number.NaN;
      const openRoots = blockedRootsByRef.get(task.identifier) ?? [];
      const reclassifyLegacyTodo =
        task.status === STATUS_TODO && stall.reason === "unknown_stall" && openRoots.length > 0;
      const blockers = reclassifyLegacyTodo
        ? openRoots.map((root) => ({
            ref: root.ref ?? root.id ?? UNKNOWN_VALUE,
            status: root.status ?? UNKNOWN_VALUE,
          }))
        : Array.isArray(stall.blockers)
          ? stall.blockers
          : [];
      stalls.cards.push({
        ref: task.identifier,
        title: task.title ?? null,
        status: task.status ?? null,
        reason: reclassifyLegacyTodo ? "dependency_stall" : stall.reason,
        since,
        age_ms: Number.isFinite(at) ? Math.max(0, nowMs - at) : null,
        next_action: reclassifyLegacyTodo
          ? dependencyNextAction(openRoots)
          : (stall.next_action ?? null),
        paths: Array.isArray(stall.paths) ? stall.paths : [],
        ...(blockers.length === 0 ? {} : { blockers }),
      });
    }
    stalls.cards.sort(byAgeDesc);
  }
  stalls.total = stalls.cards.length;

  // 6c. A tracked path under a project's `.meerkat/` is informational: the
  // project chose to version the loop's own process directory. Landings are
  // unaffected — the dirt predicate exempts the directory unless the incoming
  // delta writes it — and the board never commits it. Not an attention reason
  // and not a hold: the remedy (commit it yourself, or `git rm --cached` to
  // return to the default) is the project's call.
  const runtimeTracked = { projects: [], total: 0 };
  if (board.error === null) {
    const projectNames = new Set();
    for (const task of tasks) {
      const project = String(task?.project_id ?? task?.project ?? "").trim();
      if (project !== "") projectNames.add(project);
    }
    for (const project of [...projectNames].slice(0, RUNTIME_TRACKED_MAX_PROJECTS)) {
      const target = resolveWakeTarget({ project, projectsJson: opts.projectsJson });
      if (target.ok !== true) continue;
      const tracked = gitRead(git, target.dir, ["ls-files", "-z", "--", ".meerkat"]);
      if (tracked === null) continue;
      const paths = tracked.split("\0").filter((path) => path !== "");
      if (paths.length === 0) continue;
      runtimeTracked.projects.push({
        project,
        project_dir: target.dir,
        count: paths.length,
        paths: paths.slice(0, RUNTIME_TRACKED_MAX_PATHS),
        capped: paths.length > RUNTIME_TRACKED_MAX_PATHS,
      });
    }
    runtimeTracked.total = runtimeTracked.projects.length;
  }

  // 6a. A stale claim is only recoverable while some handoff row can still be
  // dispatched. When every row for the card is terminal (`failed`/`done`) the
  // stale re-claim has no work to pick up and the card waits for a human — the
  // exact dead state TP-0077 sat in for ten hours. Reported, never acted on.
  const undispatched = { cards: [], total: 0 };
  if (board.error === null && queue.error === null) {
    const handoffRows = queueRows.filter(
      (row) => String(row?.queue_kind ?? QUEUE_KIND.HANDOFF) !== QUEUE_KIND.QUESTION,
    );
    const liveCards = new Set(
      handoffRows
        .filter((row) => row?.status === QUEUE_STATUS.PENDING || row?.status === QUEUE_STATUS.PROCESSING)
        .map((row) => String(row?.card ?? "")),
    );
    const lastByCard = new Map();
    for (const row of handoffRows) {
      const ref = String(row?.card ?? "");
      if (ref !== "") lastByCard.set(ref, row);
    }
    undispatched.cards = stuck.in_progress
      .filter((entry) => !liveCards.has(String(entry.ref)))
      .map((entry) => {
        const row = lastByCard.get(String(entry.ref)) ?? null;
        return {
          ...entry,
          queue_row:
            row === null
              ? null
              : {
                  status: row?.status ?? null,
                  attempts: row?.attempts ?? null,
                  recoveries: row?.recoveries ?? null,
                  retry_at: row?.retry_at ?? null,
                  last_error: row?.lastError ?? null,
                  failure_reason: row?.failure_reason ?? null,
                },
        };
      });
  }
  undispatched.total = undispatched.cards.length;

  // 6b. The admission-deferral ledger. A missing file is a fresh install, not an
  // error; only a malformed one is reported.
  let deferralRows = [];
  try {
    const read = readDeferralLedger(stateDir);
    if (read.error !== null) errors.push(`deferrals: ${read.error}`);
    deferralRows = Object.values(read.value.cards ?? {});
  } catch (error) {
    errors.push(`deferrals: ${error.message}`);
  }

  // A refused claim is ordinary competition, counted on its own field. It is
  // reported apart from `looping.deferrals`: that list filters on the shared
  // streak, and a claim-only entry has no streak to reach.
  const claimRefusals = deferralRows
    .filter((entry) => Number(entry?.claim_refusals ?? 0) > 0)
    .map((entry) => ({
      ref: entry.identifier ?? null,
      count: Number(entry.claim_refusals),
      last_at: entry.claim_last_at ?? null,
      last_reason: entry.claim_last_reason ?? null,
    }))
    .sort((left, right) => String(left.ref).localeCompare(String(right.ref)));

  // 6c. The workflow de-duplication ledger. A workflow action that fails every
  // pass is a standing alarm with no card of its own; without this the only
  // evidence is the log. `workflow_action_failed|` is the exact prefix — the
  // `_escalated` sibling is the same failure re-sent, not a second one.
  const workflowActions = [];
  let workflowLedgerSeen = null;
  try {
    const read = readJsonFile(statePathsForDir(stateDir).workflowLedger, null);
    if (read.error !== null) errors.push(`workflow_ledger: ${read.error}`);
    const seen = read.value?.seen;
    if (seen !== null && typeof seen === "object" && !Array.isArray(seen)) {
      workflowLedgerSeen = seen;
      for (const [key, entry] of Object.entries(seen)) {
        if (!key.startsWith("workflow_action_failed|")) continue;
        workflowActions.push({
          key,
          first_seen: typeof entry?.first_seen === "string" ? entry.first_seen : null,
          count: Number.isInteger(entry?.count) ? entry.count : null,
        });
      }
      workflowActions.sort((left, right) => left.key.localeCompare(right.key));
    }
  } catch (error) {
    errors.push(`workflow_ledger: ${error.message}`);
  }

  // A hold written by a path that does not set `meta.loop_hold_code` (the
  // stale-claim, crash and claim-release holds) is invisible to `looping.held`.
  // The board status is the fact; the code is optional evidence.
  const blockedCards =
    board.error === null
      ? tasks
          .filter((task) => String(task?.status ?? "") === STATUS_BLOCKED)
          .map((task) => {
            const since = task.blocked_at ?? task.status_changed_at ?? task.updated_at ?? null;
            const at = since === null ? Number.NaN : Date.parse(since);
            return {
              ref: task.identifier ?? null,
              title: task.title ?? null,
              blocked_reason: blockedReasonOf(task),
              hold_code:
                typeof task?.meta?.loop_hold_code === "string" && task.meta.loop_hold_code !== ""
                  ? task.meta.loop_hold_code
                  : null,
              since,
              age_ms: Number.isFinite(at) ? Math.max(0, nowMs - at) : null,
            };
          })
          .sort((left, right) => String(left.ref).localeCompare(String(right.ref)))
      : [];
  const notifyConfigured = typeof opts?.notify === "string" && opts.notify.trim() !== "";
  const blockedByReason =
    board.error === null
      ? summarizeBlockedByReason(tasks, nowMs)
      : { total: 0, oldest_age_ms: null, by_reason: [] };
  const blockedFormatted = formatBlockedSummary(blockedByReason, { notifyConfigured });
  const blockedSummary = {
    total: blockedByReason.total,
    oldest_age_ms: blockedByReason.oldest_age_ms,
    by_reason: blockedByReason.by_reason,
    notify_configured: notifyConfigured,
    no_notify_warning: blockedFormatted.noNotifyWarning,
  };

  // 7. The cards that look like they are looping. The board half reuses the
  // same snapshot; the local halves read the queue and ledger rows the sections
  // above already loaded — no second file read. A card the board knows is
  // finished is dropped from the local halves: its failures are history. When
  // the board cannot be read that filter is unavailable and the local halves
  // still report, which is the conservative direction for an inspection.
  const boardLoop =
    board.error === null
      ? boardLoopFindings(tasks, byId, nowMs)
      : { rework_rounds: [], review_reopens: [] };
  // Cards the loop has already parked (a loop breaker wrote `meta.loop_hold_code`
  // and moved them to `blocked`). They are current state, not history: a human
  // must decide, and the row says which cycle and E-code asked.
  const heldCards =
    board.error === null
      ? tasks
          .filter((task) => {
            if (String(task?.status ?? "") !== STATUS_BLOCKED) return false;
            const code = task?.meta?.loop_hold_code;
            return typeof code === "string" && code !== "";
          })
          .map((task) => {
            const since = task.status_changed_at ?? task.updated_at ?? task.created_at ?? null;
            const at = since === null ? Number.NaN : Date.parse(since);
            return {
              ref: task.identifier,
              title: task.title ?? null,
              code: task.meta.loop_hold_code,
              e_code: task.meta.loop_hold_e_code ?? null,
              round: task.delivery_round ?? null,
              since: since ?? null,
              age_ms: Number.isFinite(at) ? Math.max(0, nowMs - at) : null,
            };
          })
          .sort(byAgeDesc)
      : [];
  // The other three dead ends, each read from the source that owns it: the
  // board for a human wait and an unowned card, the queue for a director row
  // that exhausted its bound, and the session records for a live agent child
  // whose row outlived the turn bound.
  const awaitingCards =
    board.error === null
      ? tasks
          .filter((task) => String(task?.status ?? "") === STATUS_AWAITING)
          .map((task) => {
            const since = task.status_changed_at ?? task.created_at ?? null;
            const at = Date.parse(String(since ?? ""));
            return {
              ref: task.identifier,
              title: task.title ?? null,
              reason: task.awaiting_reason ?? null,
              since: since ?? null,
              age_ms: Number.isFinite(at) ? Math.max(0, nowMs - at) : null,
            };
          })
          .sort(byAgeDesc)
      : [];

  const questionLane = (() => {
    const byCard = new Map();
    for (const row of queueRows) {
      if (String(row?.queue_kind ?? "") !== QUEUE_KIND.QUESTION) continue;
      if (String(row?.status ?? "") !== QUEUE_STATUS.FAILED) continue;
      // An intake row has no card ref; its request id is the readable handle.
      const ref = String(row?.card ?? row?.request_id ?? "");
      if (ref === "") continue;
      const entry =
        byCard.get(ref) ?? {
          ref,
          lane:
            row?.intake === true
              ? "intake"
              : row?.triage === true
                ? "triage"
                : row?.route === true
                  ? "route"
                  : QUESTION_LANE_ROLE,
          rows: 0,
          attempts: 0,
          last_error: null,
          last_at: null,
        };
      entry.rows += 1;
      entry.attempts += Math.max(1, Number(row?.attempts ?? 0));
      if (entry.last_error === null) entry.last_error = row?.lastError ?? null;
      const at = String(row?.completedAt ?? row?.enqueuedAt ?? "");
      if (entry.last_at === null || (at !== "" && at > entry.last_at)) entry.last_at = at || null;
      byCard.set(ref, entry);
    }
    return [...byCard.values()];
  })();

  // An accepted producer whose required handoff has no decision for its
  // current round. A triage row that is still pending/processing suppresses the
  // finding (the decision is in flight); a freshly accepted card gets a grace
  // window so the next poll can enqueue the row first.
  const HANDOFF_TRIAGE_GRACE_MS = 10 * 60_000;
  const openTriage = new Set(
    queueRows
      .filter(
        (row) =>
          row?.triage === true &&
          String(row?.status ?? "") !== QUEUE_STATUS.DONE &&
          String(row?.status ?? "") !== QUEUE_STATUS.FAILED,
      )
      .map((row) => String(row?.card ?? "")),
  );
  // This finding is about **done** producer cards, which no local file names
  // before the triage row exists. Its read is the scope the judgement is about
  // (`status=done meta.stage_handoff=required`), not a page of board history.
  const handoffUnconsumed =
    board.error === null
      ? handoffTasks
          .filter((task) => {
            if (String(task?.status ?? "") !== STATUS_DONE) return false;
            if (isContainer(task)) return false;
            if (reviewIdentityOf(task).isReview) return false;
            const meta = task?.meta ?? {};
            if (String(meta.stage_handoff ?? "") !== "required") return false;
            const round = Number(task?.delivery_round);
            if (!Number.isFinite(round)) return false;
            if (markerMatches(meta.handoff_consumed_round, round)) return false;
            if (markerMatches(meta.handoff_declined_round, round)) return false;
            const ref = String(task?.identifier ?? "");
            if (ref === "" || openTriage.has(ref)) return false;
            const at = Date.parse(String(task?.status_changed_at ?? ""));
            if (Number.isFinite(at) && nowMs - at < HANDOFF_TRIAGE_GRACE_MS) return false;
            return true;
          })
          .map((task) => ({
            ref: task.identifier,
            title: task.title ?? null,
            round: Number(task.delivery_round),
            since: task.status_changed_at ?? null,
            age_ms: Number.isFinite(Date.parse(String(task.status_changed_at ?? "")))
              ? Math.max(0, nowMs - Date.parse(String(task.status_changed_at)))
              : null,
          }))
          .sort(byAgeDesc)
      : [];

  const unownedCards =
    board.error === null
      ? tasks
          .filter(
            (task) =>
              String(task?.status ?? "") === STATUS_TODO &&
              !isContainer(task) &&
              (() => {
                const assignee = task?.assignee ?? {};
                const id = typeof assignee.id === "string" ? assignee.id : "";
                const name = typeof assignee.display_name === "string" ? assignee.display_name : "";
                return id === "" && name === "";
              })(),
          )
          .map((task) => {
            const since = task.updated_at ?? task.created_at ?? null;
            const at = Date.parse(String(since ?? ""));
            return {
              ref: task.identifier,
              title: task.title ?? null,
              since: since ?? null,
              age_ms: Number.isFinite(at) ? Math.max(0, nowMs - at) : null,
            };
          })
          .filter((card) => card.age_ms !== null && card.age_ms >= ROUTE_UNASSIGNED_MS)
          .sort(byAgeDesc)
      : [];

  const orphanRecoveryRead = readOrphanRecoveryLedger(stateDir);
  if (orphanRecoveryRead.error !== null) {
    errors.push(`orphan_recoveries: ${orphanRecoveryRead.error}`);
  }
  const orphanIdleReapMs = Number(opts?.orphanIdleReapMs ?? DEFAULT_ORPHAN_IDLE_REAP_MS);
  const maxOrphanRecoveries = Number(opts?.maxOrphanRecoveries ?? DEFAULT_MAX_ORPHAN_RECOVERIES);
  const orphanRecoverySummary = summarizeOrphanRecoveryLedger(orphanRecoveryRead.value);
  const orphanRecovery = {
    orphan_idle_reap_ms: orphanIdleReapMs,
    max_orphan_recoveries: maxOrphanRecoveries,
    ...orphanRecoverySummary,
  };

  const orphanedRows = (() => {
    const read = readWorkerSessions(stateDir);
    const bound = STALE_CLAIM_FALLBACK_MS;
    const alive = typeof deps.isAlive === "function" ? deps.isAlive : isProcessAlive;
    const ownersByKey = new Map();
    const ownersByCwd = new Map();
    for (const [key, record] of Object.entries(read.workers ?? {})) {
      const pid = Number(record?.pid);
      if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) continue;
      const since = Date.parse(
        String(record?.startedAt ?? record?.lastUsedAt ?? record?.lastHeartbeatAt ?? ""),
      );
      const age = Number.isFinite(since) ? Math.max(0, nowMs - since) : null;
      const owner = { key, pid, age, record };
      ownersByKey.set(key, owner);
      if (typeof record?.cwd === "string" && record.cwd !== "") {
        const list = ownersByCwd.get(record.cwd) ?? [];
        list.push(owner);
        ownersByCwd.set(record.cwd, list);
      }
    }
    const resolveOwner = (row, ref) => {
      const rowRole = row?.role === "reviewer" || row?.review === true ? "reviewer" : ROLE_LANE.WORKER;
      const keyOwnerMatches = (candidate) => {
        if (candidate === undefined) return false;
        const recCard =
          typeof candidate.record?.card === "string" && candidate.record.card.trim() !== ""
            ? candidate.record.card.trim()
            : null;
        return recCard === null || ref === null || recCard === ref;
      };
      const directKey =
        typeof row?.worker_key === "string" && row.worker_key !== "" ? row.worker_key : null;
      if (directKey !== null) {
        const hit = ownersByKey.get(directKey);
        if (keyOwnerMatches(hit)) return hit;
      }
      const claimedBy =
        typeof row?.claimedBy === "string" && row.claimedBy !== "" ? row.claimedBy : null;
      if (claimedBy !== null) {
        const hit = ownersByKey.get(claimedBy);
        if (keyOwnerMatches(hit)) return hit;
      }
      const targetDir =
        typeof row?.target_dir === "string" && row.target_dir !== "" ? row.target_dir : null;
      if (targetDir !== null && ref !== null) {
        const candidates = ownersByCwd.get(targetDir) ?? [];
        for (const candidate of candidates) {
          const recCard =
            typeof candidate.record?.card === "string" && candidate.record.card.trim() !== ""
              ? candidate.record.card.trim()
              : null;
          if (recCard === null || recCard !== ref) continue;
          const recRole =
            typeof candidate.record?.role === "string" && candidate.record.role !== ""
              ? candidate.record.role
              : null;
          if (recRole !== null && recRole !== rowRole) continue;
          return candidate;
        }
      }
      return undefined;
    };
    const rows = [];
    for (const row of queueRows) {
      if (String(row?.status ?? "") !== QUEUE_STATUS.PROCESSING) continue;
      // A review card now runs in its own claimed session, so a stale review
      // handoff is the same finding as a stale worker one.
      const ref = typeof row?.card === "string" && row.card.trim() !== "" ? row.card.trim() : null;
      const owner = resolveOwner(row, ref);
      if (owner === undefined) continue;
      const boardTask = ref !== null ? (boardByRef.get(ref) ?? null) : null;
      const lastActMs = latestActivityMs({ record: owner.record, row });
      const idleMs = lastActMs === null ? null : Math.max(0, nowMs - lastActMs);
      const hb =
        boardTask !== null && String(boardTask.status ?? "") === STATUS_IN_PROGRESS
          ? evaluateHeartbeatStale({
              heartbeatAt: boardTask.heartbeat_at ?? null,
              claimedAt: boardTask.claimed_at ?? null,
              rowClaimedAt: row?.claimedAt ?? null,
              startedAt: owner.record?.startedAt ?? row?.startedAt ?? null,
              nowMs,
              heartbeatStaleMs: HEARTBEAT_FRESH_MS,
            })
          : { stale: false, ageMs: null };
      const pastFallback = owner.age !== null && owner.age >= bound;
      const pastDualThreshold =
        Number.isFinite(orphanIdleReapMs) &&
        orphanIdleReapMs > 0 &&
        idleMs !== null &&
        idleMs >= orphanIdleReapMs &&
        hb.stale === true;
      if (!pastFallback && !pastDualThreshold) continue;
      const cardRec = ref !== null ? (orphanRecoveryRead.value.cards?.[ref] ?? null) : null;
      rows.push({
        ref,
        ...(boardTask?.title ? { title: boardTask.title } : {}),
        owner: owner.key,
        pid: owner.pid,
        age_ms: owner.age ?? idleMs,
        bound_ms: pastFallback ? bound : orphanIdleReapMs,
        idle_ms: idleMs,
        heartbeat_age_ms: hb.ageMs,
        orphan_recoveries: Number(cardRec?.count ?? 0),
        max_orphan_recoveries: maxOrphanRecoveries,
      });
    }
    return rows.sort(byAgeDesc);
  })();

  const looping = {
    rework_rounds: boardLoop.rework_rounds,
    review_reopens: boardLoop.review_reopens,
    dispatch_retries: queueLoopFindings(queueRows, boardByRef),
    subagent_failures: ledgerLoopFindings(ledgerRows, boardByRef),
    deferrals: deferralLoopFindings(deferralRows, boardByRef, nowMs),
    held: heldCards,
    awaiting: awaitingCards,
    question_lane: questionLane,
    unowned: unownedCards,
    orphaned: orphanedRows,
    landing_conflicts: landingLoopFindings(workflowLedgerSeen, boardByRef, nowMs),
    total: 0,
  };
  // One card, one count: a card may be named by more than one list, and the
  // attention total must not double-count it.
  const loopRefs = new Set();
  for (const list of [
    looping.rework_rounds,
    looping.review_reopens,
    looping.dispatch_retries,
    looping.subagent_failures,
    looping.deferrals,
    looping.held,
    looping.awaiting,
    looping.question_lane,
    looping.unowned,
    looping.orphaned,
    looping.landing_conflicts,
  ]) {
    for (const card of list) {
      if (typeof card.ref === "string" && card.ref !== "") loopRefs.add(card.ref);
    }
  }
  looping.total = loopRefs.size;

  // An approval the board refused leaves `meta.accepted_by` on a card that is
  // still `in_review`: the marker records an acceptance the row never reached.
  // The workflow pass now routes that refusal back for a new round (which bumps
  // the round and turns the marker into history), so what remains here is a
  // card the reopen has not reached yet — or a verdict written before it could.
  const blockedAcceptance = { cards: [], total: 0 };
  if (board.error === null) {
    blockedAcceptance.cards = tasks
      .filter((task) => {
        if (task?.status !== STATUS_IN_REVIEW) return false;
        const acceptedBy = task?.meta?.accepted_by;
        const acceptedRound = task?.meta?.accepted_round;
        if (typeof acceptedBy !== "string" || acceptedBy === "") return false;
        if (acceptedRound === undefined || acceptedRound === null || String(acceptedRound) === "") {
          return false;
        }
        return String(acceptedRound) === String(task?.delivery_round ?? "");
      })
      .map((task) => {
        const since = task.status_changed_at ?? task.created_at ?? null;
        const at = since === null || since === undefined ? Number.NaN : Date.parse(since);
        return {
          ref: task.identifier,
          title: task.title ?? null,
          round: task.delivery_round ?? null,
          accepted_by: task.meta.accepted_by,
          since: since ?? null,
          age_ms: Number.isFinite(at) ? Math.max(0, nowMs - at) : null,
        };
      })
      .sort(byAgeDesc);
  }
  blockedAcceptance.total = blockedAcceptance.cards.length;

  // 8. Acceptances whose lane never landed. `done` is the board's answer, not
  // git's: a card worked in a tree the loop never registered is accepted with
  // its branch still unmerged, and nothing else looks. Only `done` counts — a
  // `canceled` branch is abandoned work, and an active lane is correctly open.
  // The project's directory comes from the loop's own map (`projects.json`), not
  // from the card: `meta.target` is an opaque label, not a checkout path.
  //
  // Only the **delivery round** decides. A rework leaves its rejected round's
  // tree and branch behind (`lane/<ref>-rN`, unmerged), so matching the first
  // name the way the old code did reported landed cards through their oldest
  // lane. The registry keys one record per (card, round); the delivery round is
  // the card's current `delivery_round`.
  const unlanded = { cards: [], total: 0 };
  if (board.error === null) {
    // Only cards the loop's own files name: a lane the loop created is in the
    // registry (or named by a queue/ledger/hold row), and a done card named
    // nowhere locally is not one of its lanes. The exact-branch fallback still
    // runs for those named-but-unregistered cards.
    const byProject = new Map();
    for (const task of namedTasks) {
      if (task?.status !== STATUS_DONE || reviewIdentityOf(task).isReview) continue;
      const project = String(task?.project_id ?? task?.project ?? "").trim();
      if (project === "") continue;
      if (!byProject.has(project)) byProject.set(project, []);
      byProject.get(project).push(task);
    }
    const recordsByRef = new Map();
    for (const record of readWorkspaceRegistry(stateDir).workspaces) {
      const ref = String(record?.identifier ?? "");
      if (ref === "") continue;
      if (!recordsByRef.has(ref)) recordsByRef.set(ref, []);
      recordsByRef.get(ref).push(record);
    }
    for (const [project, cards] of byProject) {
      const target = resolveWakeTarget({ project, projectsJson: opts.projectsJson });
      if (target.ok !== true) {
        skipped.push(`unlanded: ${project} (${target.code})`);
        continue;
      }
      // Landing advances the project's **integration branch**, which need not be
      // what the human's checkout is on: with a declared `merge_ref` the ref is
      // moved without touching the checkout. Judge that branch, not HEAD.
      const declared = target.entry !== null && target.entry !== undefined
        ? target.entry.merge_ref
        : null;
      const integrationRef =
        typeof declared === "string" && declared.trim() !== "" ? declared.trim() : "HEAD";
      const worktreeText = gitRead(git, target.dir, ["worktree", "list", "--porcelain"]);
      const unmergedText = gitRead(git, target.dir, ["branch", "--no-merged", integrationRef]);
      if (worktreeText === null || unmergedText === null) {
        skipped.push(`unlanded: ${project} (git unavailable)`);
        continue;
      }
      const worktrees = parseWorktrees(worktreeText);
      const open = parseUnmerged(unmergedText);
      for (const task of cards) {
        const ref = String(task.identifier ?? "");
        if (ref === "") continue;
        const round = Number(task.delivery_round ?? 1);
        // A recorded landing is the strongest fact: the merge commit is in the
        // integration branch even when the lane branch itself was never merged.
        // A sha git cannot place is unknown, not evidence of absence.
        const landedSha =
          typeof task.meta?.landed_sha === "string" ? task.meta.landed_sha.trim() : "";
        if (
          landedSha !== "" &&
          gitRead(git, target.dir, ["merge-base", "--is-ancestor", landedSha, integrationRef]) !== null
        ) {
          continue;
        }
        const records = recordsByRef.get(ref) ?? [];
        const record = records.find((entry) => Number(entry.round) === round) ?? null;
        let branch = null;
        if (record !== null) {
          // The delivery round's own record: only its branch is judged, and the
          // path reported is the live worktree for it (null after a cleanup).
          if (open.has(record.branch)) branch = record.branch;
        } else if (records.length === 0) {
          // Never registered — the only honest guess is the delivery round's
          // exact branch name, never a `<ref>-*` prefix that names an old round.
          // A lane created before the title-slug rule has no slug, so both exact
          // names are checked; a card whose title changed since creation is the
          // one case this cannot see, and the registry covers every registered
          // lane before this fallback runs.
          const candidate = [laneBranch(ref, round, task.title), laneBranch(ref, round)].find(
            (name) => open.has(name),
          );
          if (candidate !== undefined) branch = candidate;
        }
        // No record for a card the registry knows means the delivery round's
        // record was removed after its successful merge — landed.
        if (branch === null) continue;
        const tree = worktrees.find((row) => row.branch === branch);
        unlanded.cards.push({ ref, title: task.title ?? null, branch, path: tree?.path ?? null });
      }
    }
    unlanded.cards.sort((left, right) => left.ref.localeCompare(right.ref));
  }
  unlanded.total = unlanded.cards.length;

  // 8b. Acceptances parked on an environmental landing failure. The card stays
  // `in_review` (a board move would bump the delivery round and orphan the
  // report it is bound to), so the loop's own ledger is the only place this is
  // visible. The console reads the same file. Terminal cards and superseded
  // rounds are history, not attention.
  const landingBlocked = {
    file: landingHoldPath(stateDir),
    cards: [],
    total: 0,
    error: null,
  };
  try {
    const read = readLandingHoldLedger(stateDir);
    landingBlocked.error = read.error;
    // A malformed ledger is a read failure like the deferral and workflow
    // ledgers': the holds it carried are unknown, so the report is not healthy.
    if (read.error !== null) errors.push(`landing_blocked: ${read.error}`);
    for (const entry of activeLandingHolds(read.value)) {
      // An `unlanded` hold is the landing side's record about a terminal card:
      // the patrol judges it against git and drops it once its lane has settled,
      // and a genuinely unmerged lane is section 8's `unlanded` report. It is
      // not a checkout a human has to clean, so it is not a `landing_blocked`
      // row. Dirty checkouts and merge conflicts still are.
      if (entry.kind === "unlanded") continue;
      const boardTask = board.error === null ? boardByRef.get(entry.identifier) : undefined;
      if (boardTask !== undefined) {
        // Every other hold is history once the card is terminal.
        const terminal = TERMINAL_STATUSES.includes(String(boardTask.status ?? ""));
        if (terminal) continue;
        if (Number(entry.round ?? 1) !== Number(boardTask.delivery_round ?? 1)) continue;
      }
      const since = entry.first_at ?? entry.last_at ?? null;
      landingBlocked.cards.push({
        ref: entry.identifier,
        title: boardTask?.title ?? null,
        round: entry.round ?? null,
        code: entry.code ?? null,
        project_dir: entry.project_dir ?? null,
        dirty: Array.isArray(entry.dirty) ? entry.dirty : [],
        conflicts: Array.isArray(entry.conflicts) ? entry.conflicts : [],
        count: entry.count ?? null,
        first_at: since,
        last_at: entry.last_at ?? null,
        age_ms: ageSince(since, nowMs),
      });
    }
  } catch (error) {
    landingBlocked.error = error.message;
    errors.push(`landing_blocked: ${error.message}`);
  }
  landingBlocked.total = landingBlocked.cards.length;

  // A registry record whose tree and branch are both gone cannot be landed and
  // can only mislead a rework. Only cards the board snapshot knows are judged;
  // an unknown card (or a failed board read) is left alone.
  const workspaces = { file: registryPath(stateDir), total: 0, stale: [], error: null };
  try {
    const registry = readWorkspaceRegistry(stateDir);
    workspaces.total = registry.workspaces.length;
    if (board.error === null) {
      for (const record of registry.workspaces) {
        const task = boardByRef.get(record.identifier);
        if (task === undefined || TERMINAL_STATUSES.includes(String(task.status ?? ""))) {
          continue;
        }
        if (isStaleWorkspaceRecord(record, { run: git })) {
          workspaces.stale.push({
            ref: record.identifier,
            round: record.round ?? null,
            branch: record.branch ?? null,
            path: record.path ?? null,
            project_dir: record.project_dir ?? null,
          });
        }
      }
    }
  } catch (error) {
    workspaces.error = error.message;
    errors.push(`workspaces: ${error.message}`);
  }

  // 8. The card-own worker sessions. A blocked/stale record means a resume was
  // attempted and failed; a missing worktree means the session cannot run where
  // it was created. A missing file is a fresh install, not an error.
  const workers = {
    total: 0,
    running: 0,
    by_status: {},
    by_resume_state: {},
    blocked: [],
    stale: [],
    missing_worktree: [],
    error: null,
  };
  try {
    const read = readWorkerSessions(stateDir);
    const records = Object.entries(read.workers ?? {});
    workers.total = records.length;
    for (const [key, record] of records) {
      const status = String(record?.status ?? "idle");
      workers.by_status[status] = (workers.by_status[status] ?? 0) + 1;
      if (workerRecordIsRunning(record)) workers.running += 1;
      const resumeState = String(record?.resumeState ?? "fresh");
      workers.by_resume_state[resumeState] = (workers.by_resume_state[resumeState] ?? 0) + 1;
      if (record?.blocked === true || status === "blocked") {
        workers.blocked.push({ key, card: record?.card ?? null, error: record?.lastError ?? null });
      }
      if (status === "stale") {
        workers.stale.push({ key, card: record?.card ?? null, error: record?.lastError ?? null });
      }
      // Closed records are retained for resume and keep their worktree path
      // forever, so a cleaned-up lane would otherwise count on every run. Only
      // a record that was never closed can still want its tree; `closedAt` is
      // the same closure fact `workerRecordIsRunning` reads.
      if (
        record?.closedAt == null &&
        typeof record?.worktree === "string" &&
        record.worktree !== "" &&
        !existsSync(record.worktree)
      ) {
        workers.missing_worktree.push({
          key,
          card: record?.card ?? null,
          worktree: record.worktree,
        });
      }
    }
    if (read.error !== null) workers.error = read.error;
  } catch (error) {
    workers.error = error.message;
    errors.push(`workers: ${error.message}`);
  }

  // 8c. Orphaned / leaked agent child processes (TP-0799): surfaces both
  // persisted `leaked: true` (or closed-but-alive) records in
  // `sessions.state.json` and live untracked OS children of the resident pool
  // whose command line matches a resident agent CLI. Strictly read-only.
  const orphanedChildren = (() => {
    try {
      const sessionsRead = readJsonFile(join(stateDir, QUEUE_FILES.sessions), null);
      const projects =
        sessionsRead.value &&
        typeof sessionsRead.value === "object" &&
        sessionsRead.value.projects &&
        typeof sessionsRead.value.projects === "object"
          ? sessionsRead.value.projects
          : (supervisor?.pool?.projects ?? {});
      const managedPids = Array.isArray(sessionsRead.value?.managedPids)
        ? sessionsRead.value.managedPids
        : (supervisor?.pool?.managedPids ?? []);
      const retiredTokens = Array.isArray(sessionsRead.value?.retiredTokens)
        ? sessionsRead.value.retiredTokens
        : [];
      const activeTokens = Array.isArray(sessionsRead.value?.activeTokens)
        ? sessionsRead.value.activeTokens
        : [];
      const detected = detectOrphanedChildren({
        projects,
        managedPids,
        retiredTokens,
        activeTokens,
        poolPid: supervisor?.pool?.poolPid ?? null,
        poolLive: supervisor?.pool?.live === true,
        runningSessions: workers.running,
        isAlive: typeof deps.isAlive === "function" ? deps.isAlive : isProcessAlive,
        startToken: typeof deps.startToken === "function" ? deps.startToken : undefined,
        listChildren:
          typeof deps.listChildProcesses === "function" ? deps.listChildProcesses : undefined,
        listProcessTable:
          typeof deps.listProcessTable === "function" ? deps.listProcessTable : undefined,
        findEnvTokenProcesses:
          typeof deps.findEnvTokenProcesses === "function" ? deps.findEnvTokenProcesses : undefined,
        readProcessInfo:
          typeof deps.readProcessInfo === "function" ? deps.readProcessInfo : undefined,
        nowMs,
      });
      return { ...detected, error: null };
    } catch (error) {
      errors.push(`orphaned_children: ${error.message}`);
      return {
        total: 0,
        leaked: [],
        untracked: [],
        descendants: [],
        excess: [],
        live_children: 0,
        running_sessions: workers.running,
        excess_children: 0,
        leaked_processes: 0,
        error: error.message,
      };
    }
  })();

  // 8d. Live workers whose heartbeat exceeded HEARTBEAT_FRESH_MS (TP-0854 A5):
  // worker OS liveness stays distinct from heartbeat freshness so a slow but
  // alive worker is still counted live while heartbeat staleness is surfaced
  // under its own `stale_heartbeat` metric.
  const staleHeartbeat = (() => {
    try {
      const sessionsRead = readJsonFile(join(stateDir, QUEUE_FILES.sessions), null);
      const boardHeartbeats = new Map();
      if (board.error === null) {
        for (const task of tasks) {
          if (String(task?.status ?? "") !== STATUS_IN_PROGRESS) continue;
          const ref = typeof task?.identifier === "string" ? task.identifier.trim() : "";
          if (ref === "") continue;
          boardHeartbeats.set(ref, {
            heartbeatAt: typeof task.heartbeat_at === "string" ? task.heartbeat_at : null,
            startedAt: typeof task.claimed_at === "string" ? task.claimed_at : null,
          });
        }
      }
      const checked = inspectLiveWorkers(sessionsRead.value, {
        isAlive: typeof deps.isAlive === "function" ? deps.isAlive : isProcessAlive,
        startToken: typeof deps.startToken === "function" ? deps.startToken : undefined,
        now,
        heartbeatFreshMs: HEARTBEAT_FRESH_MS,
        boardHeartbeats: boardHeartbeats.size > 0 ? boardHeartbeats : null,
      });
      return {
        total: checked.stale_heartbeat,
        live_workers: checked.live,
        threshold_ms: checked.threshold_ms,
        workers: checked.stale_workers,
        error: null,
      };
    } catch (error) {
      errors.push(`stale_heartbeat: ${error.message}`);
      return {
        total: 0,
        live_workers: 0,
        threshold_ms: HEARTBEAT_FRESH_MS,
        workers: [],
        error: error.message,
      };
    }
  })();

  // 9. The evolutions (ADR 0027 §6.3, TP-0233): the round, the slice/safety
  // position, the last checkpoint and hold, the digest, and the newest
  // evaluation's unmet criteria. These are the four questions G8 names, and
  // they are answered without opening the children.
  //
  // Three bounded read-only calls per evolution — its increment history
  // (`--meta evolution_of`, archived included, which is what makes a detached
  // round still visible), its review list, and that review's report. A failure
  // is an `errors` entry, never a reason to stop the report: the doctor is the
  // tool a broken board sends you to.
  const evolutions = { total: 0, items: [], error: null };
  if (board.error === null) {
    try {
      for (const card of tasks) {
        if (String(card?.kind ?? "") !== TASK_KIND.EVOLUTION) continue;
        const ref = String(card.identifier ?? "");
        if (ref === "") continue;

        let history = null;
        const historyRead = inspectRead(opts, [
          "issue",
          "list",
          "--meta",
          `evolution_of=${ref}`,
          "--include-archived",
          "--limit",
          String(EVOLUTION_HISTORY_LIMIT),
        ]);
        if (historyRead.ok) {
          history = Array.isArray(historyRead.data?.tasks) ? historyRead.data.tasks : [];
        } else {
          errors.push(`evolutions: ${ref}: increment history unreadable: ${historyRead.error}`);
        }
        // The active board page omits terminal children, so the increment's
        // attached set comes from the history read (which includes archived
        // rows) whenever it succeeded; the snapshot is the degraded fallback.
        const children =
          history === null
            ? tasks.filter((task) => task.parent_id === card.id)
            : history.filter((task) => task.parent_id === card.id);

        const reviewReport = readNewestEvolutionReport({ opts, ref, errors });
        evolutions.items.push(evolutionFactsOf(card, { children, history, reviewReport }));
      }
      evolutions.items.sort((left, right) => String(left.ref).localeCompare(String(right.ref)));
    } catch (error) {
      evolutions.error = error.message;
      errors.push(`evolutions: ${error.message}`);
    }
    evolutions.total = evolutions.items.length;
  }

  const attentionReasons = [];
  if (stuck.total > 0) attentionReasons.push(`stuck_cards: ${stuck.total}`);
  if (undispatched.total > 0) {
    attentionReasons.push(`undispatched_claims: ${undispatched.total}`);
  }
  // A board with todo work and no dispatchable card is the state that used to
  // read as a healthy `poll: 0 action(s)` for hours.
  if (dispatch.checked === true && dispatch.candidates === 0 && dispatch.todo > 0) {
    attentionReasons.push(`dispatch: 0 of ${dispatch.todo} todo card(s)`);
  }
  if (reviewUnapplied.total > 0) {
    attentionReasons.push(`review_unapplied: ${reviewUnapplied.total}`);
  }
  if (looping.total > 0) attentionReasons.push(`looping: ${looping.total}`);
  if (blockedAcceptance.total > 0) {
    attentionReasons.push(`blocked_acceptance: ${blockedAcceptance.total}`);
  }
  if (unlanded.total > 0) attentionReasons.push(`unlanded: ${unlanded.total}`);
  if (landingBlocked.total > 0) {
    attentionReasons.push(`landing_blocked: ${landingBlocked.total}`);
  }
  if (workspaces.stale.length > 0) {
    attentionReasons.push(`stale_workspaces: ${workspaces.stale.length}`);
  }
  const workerIssues = new Set([
    ...workers.blocked.map((record) => record.key),
    ...workers.stale.map((record) => record.key),
  ]);
  if (workerIssues.size > 0) {
    attentionReasons.push(`workers: ${workerIssues.size}`);
  }
  if (workers.missing_worktree.length > 0) {
    attentionReasons.push(`worker_worktrees: ${workers.missing_worktree.length}`);
  }
  if (orphanedChildren.total > 0) {
    attentionReasons.push(`orphaned_children: ${orphanedChildren.total}`);
  }
  if (orphanedChildren.excess_children > 0) {
    attentionReasons.push(`excess_children: ${orphanedChildren.excess_children}`);
  }
  if (staleHeartbeat.total > 0) {
    attentionReasons.push(`stale_heartbeat: ${staleHeartbeat.total}`);
  }
  if (cycles.needs_human > 0) {
    attentionReasons.push(`cycles: ${cycles.needs_human} need a human`);
  }
  if (blockedCards.length > 0) {
    attentionReasons.push(`blocked_cards: ${blockedCards.length}`);
  }
  if (queue.failed > 0) attentionReasons.push(`queue: ${queue.failed} failed`);
  // Display only: a long turn may be productive work, but it is the one fact
  // that shows a live-but-stuck pool now that no timer ends it.
  if (longTurns.total > 0) attentionReasons.push(`long_turns: ${longTurns.total}`);
  // The symptom layer: a card the watchdog has already marked. The record is
  // the loop's; this line makes it discoverable from the inspection too.
  if (stalls.total > 0) attentionReasons.push(`stalls: ${stalls.total}`);
  // An evolution is a person's to unfreeze or restart. A draft waits for the
  // freeze; a stopped one waits for the decision the director declined to make;
  // a no-done increment and an orphaned child are both findings of a container
  // that cannot advance itself.
  const evolutionCount = (test) => evolutions.items.filter(test).length;
  if (evolutionCount((item) => item.draft) > 0) {
    attentionReasons.push(`evolution_drafts: ${evolutionCount((item) => item.draft)}`);
  }
  if (evolutionCount((item) => item.stopped) > 0) {
    attentionReasons.push(`evolution_stopped: ${evolutionCount((item) => item.stopped)}`);
  }
  if (evolutionCount((item) => item.no_done) > 0) {
    attentionReasons.push(`evolution_no_done: ${evolutionCount((item) => item.no_done)}`);
  }
  const orphanCount = evolutions.items.reduce((sum, item) => sum + item.orphans.length, 0);
  if (orphanCount > 0) attentionReasons.push(`evolution_orphans: ${orphanCount}`);
  if (handoffUnconsumed.length > 0) {
    attentionReasons.push(`handoff_unconsumed: ${handoffUnconsumed.length}`);
  }
  if (supervisor?.verdict === SUPERVISOR_VERDICT.ABSENT || supervisor?.verdict === SUPERVISOR_VERDICT.PARTIAL) {
    attentionReasons.push(`supervisor: ${supervisor.verdict}`);
  }
  if (host.disk_low === true) {
    attentionReasons.push(
      `host_disk: low free space (${host.disk_free_gb} GB < ${host.disk_warn_free_gb} GB)`,
    );
  }
  if (board.error !== null) {
    attentionReasons.push(`board: read failed${board.code === null ? "" : ` (${board.code})`}`);
  }
  // An exact finding now, not a page-cap heuristic: the board reported more
  // active cards than the page carried. Name the gap and the lever.
  if (board.truncated) {
    attentionReasons.push(
      `board: active read truncated (${board.read} of ${board.active_total} card(s); raise --board-limit)`,
    );
  }
  if (patrol.overdue === true) attentionReasons.push("patrol: marker overdue");
  if (errors.length > 0) attentionReasons.push(`errors: ${errors.length}`);
  if (skipped.length > 0) attentionReasons.push(`skipped: ${skipped.length}`);

  return {
    read_only: true,
    ok: errors.length === 0 && skipped.length === 0,
    attention: attentionReasons.length > 0,
    attention_reasons: attentionReasons,
    generated_at: new Date(nowMs).toISOString(),
    supervisor,
    host,
    agents,
    // Where each discovered role is installed and where it will run; the same
    // report `taskctl loop` prints, carried here so a daily inspection can see a
    // role stranded on a kind whose CLI cannot start.
    roles: Array.isArray(supervisor?.roles) ? supervisor.roles : [],
    patrol,
    board,
    log,
    queue,
    long_turns: longTurns,
    subagents,
    cycles,
    workflow_actions: workflowActions,
    claim_refusals: claimRefusals,
    blocked_cards: blockedCards,
    blocked_summary: blockedSummary,
    stuck_cards: stuck,
    stalls,
    runtime_tracked: runtimeTracked.projects,
    undispatched_claims: undispatched,
    dispatch,
    review_unapplied: reviewUnapplied,
    looping,
    waiting,
    evolutions,
    handoff_unconsumed: handoffUnconsumed,
    blocked_acceptance: blockedAcceptance,
    unlanded,
    landing_blocked: landingBlocked,
    workspaces,
    workers,
    stale_heartbeat: staleHeartbeat,
    orphaned_children: orphanedChildren,
    orphan_recovery: orphanRecovery,
    errors,
    skipped,
  };
}

// ---------------------------------------------------------------------------
// The page a human reads
// ---------------------------------------------------------------------------

function minutes(ms) {
  return `${Math.round(ms / 60_000)}m`;
}

function humanReport(report) {
  const lines = [`taskctl doctor  ${report.generated_at}`];

  const pool = report.supervisor?.pool;
  for (const line of report.roles ?? []) lines.push(`  ${line}`);
  lines.push(
    `supervisor  ${report.supervisor?.verdict ?? UNKNOWN_VALUE}` +
      (pool?.live === true ? `  pool pid ${pool.poolPid}` : ""),
  );
  if (report.host) {
    const pathSuffix = report.host.disk_path ? ` on ${report.host.disk_path}` : "";
    lines.push(`host        ${formatHostDiskSummary(report.host)}${pathSuffix}`);
    if (report.host.disk_low === true) {
      lines.push("  read-only alert (no automatic host cleanup) — inspection directions:");
      for (const hint of diskInspectionHints({ logPath: report.log?.path ?? null })) {
        lines.push(`    - ${hint}`);
      }
    }
  }
  lines.push(`agents      ${report.agents.length > 0 ? report.agents.join(", ") : "(none resolved)"}`);

  const patrolDetail = [];
  if (report.patrol.age_ms !== null) patrolDetail.push(`${minutes(report.patrol.age_ms)} ago`);
  if (report.patrol.cadence_min !== null) patrolDetail.push(`cadence ${report.patrol.cadence_min}m`);
  if (report.patrol.overdue === true) patrolDetail.push("OVERDUE");
  lines.push(
    report.patrol.last_ok === null
      ? `patrol      no marker${report.patrol.marker ? ` (${report.patrol.marker})` : ""}`
      : `patrol      last_ok ${report.patrol.last_ok}` +
          (patrolDetail.length > 0 ? ` (${patrolDetail.join(", ")})` : ""),
  );

  const counts = Object.entries(report.board.counts)
    .map(([status, count]) => `${status} ${count}`)
    .join(", ");
  lines.push(
    `board       ${report.board.total} card(s)${counts === "" ? "" : ` — ${counts}`}` +
      (report.board.truncated
        ? `  ACTIVE TRUNCATED (${report.board.read} of ${report.board.active_total} card(s) read)`
        : "") +
      (report.board.error === null ? "" : `  ERROR ${report.board.error}`),
  );

  // TP-0862 — prominent homepage summary of blocked cards grouped by reason
  // with oldest stall age, plus explicit warning when `--notify` is unconfigured.
  if (report.blocked_summary && report.blocked_summary.total > 0) {
    const formatted = formatBlockedSummary(report.blocked_summary, {
      notifyConfigured: report.blocked_summary.notify_configured === true,
    });
    lines.push(`blocked     ${formatted.summaryLine}`);
    if (formatted.noNotifyWarning !== null) {
      lines.push(`  WARNING: ${formatted.noNotifyWarning}`);
    }
  }

  if (report.log.missing) {
    lines.push(`log         ${report.log.path ?? "(none)"} (missing)`);
  } else if (report.log.error !== null) {
    lines.push(`log         ${report.log.path} (unreadable: ${report.log.error})`);
  } else {
    lines.push(
      `log         ${report.log.path} (last ${report.log.lines.length} lines` +
        `${report.log.truncated ? ", older lines dropped" : ""})`,
    );
    for (const line of report.log.lines) lines.push(`  ${line}`);
  }

  lines.push(
    `queue       depth ${report.queue.depth} (pending ${report.queue.pending}, ` +
      `processing ${report.queue.processing}, failed ${report.queue.failed})`,
  );
  if (report.long_turns.total > 0) {
    lines.push(
      `long turns  ${report.long_turns.total} running > ${minutes(report.long_turns.threshold_ms)} ` +
        "(shown, never stopped)",
    );
    for (const row of report.long_turns.rows) {
      lines.push(
        `  ${row.ref ?? "?"}  ${row.worker_key ?? row.role ?? row.queue_kind}  ` +
          `since ${row.turn_started_at ?? "?"}  ${minutes(row.age_ms)}`.trimEnd(),
      );
    }
  }
  lines.push(`subagents   live ${report.subagents.live} / total ${report.subagents.total}`);
  lines.push(
    `workers     running ${report.workers.running} / total ${report.workers.total}` +
      (report.workers.blocked.length + report.workers.stale.length > 0
        ? ` (blocked ${report.workers.blocked.length}, stale ${report.workers.stale.length})`
        : ""),
  );
  if ((report.stale_heartbeat?.total ?? 0) > 0) {
    lines.push(
      `stale-hb    ${report.stale_heartbeat.total} live worker(s) with heartbeat > ${minutes(report.stale_heartbeat.threshold_ms)} ` +
        `(live ${report.stale_heartbeat.live_workers})`,
    );
    for (const worker of report.stale_heartbeat.workers) {
      const age = worker.age_ms === null ? "?" : minutes(worker.age_ms);
      lines.push(
        `  pid ${worker.pid}  ${worker.card ?? worker.key}  ${worker.reason}  ${age} > ${minutes(worker.threshold_ms)}`,
      );
    }
  }
  const leakedProcesses = Number(report.orphaned_children?.leaked_processes ?? 0);
  if (
    report.supervisor?.pool?.live === true ||
    leakedProcesses > 0 ||
    (report.orphaned_children?.total ?? 0) > 0
  ) {
    lines.push(
      `leaked      leaked processes: ${leakedProcesses} ` +
        `(live children ${report.orphaned_children?.live_children ?? 0}, ` +
        `running sessions ${report.orphaned_children?.running_sessions ?? 0})`,
    );
    const excessItems = Array.isArray(report.orphaned_children?.excess)
      ? report.orphaned_children.excess
      : [];
    const untrackedPids = new Set(
      (report.orphaned_children?.untracked ?? []).map((item) => item.pid),
    );
    for (const item of excessItems) {
      if (untrackedPids.has(item.pid)) continue;
      const meta = [item.key, item.status].filter(Boolean).join(" ");
      lines.push(
        `  pid ${item.pid}  excess  ppid ${item.ppid}` +
          `${meta ? `  ${meta}` : ""}  ${oneLine(item.command)}`.trimEnd(),
      );
    }
  }
  if ((report.orphaned_children?.total ?? 0) > 0) {
    const descList = Array.isArray(report.orphaned_children?.descendants)
      ? report.orphaned_children.descendants
      : [];
    lines.push(
      `orphans     ${report.orphaned_children.total} orphaned/leaked child process(es) ` +
        `(leaked ${report.orphaned_children.leaked.length}, untracked ${report.orphaned_children.untracked.length}` +
        `${descList.length > 0 ? `, descendants ${descList.length}` : ""})`,
    );
    for (const item of report.orphaned_children.leaked) {
      const age = item.age_ms === null ? "?" : minutes(item.age_ms);
      lines.push(
        `  pid ${item.pid ?? "?"}  ${item.kind}  ${item.key}  ${item.alive ? "alive" : "dead"}  ${age}`.trimEnd(),
      );
    }
    for (const item of report.orphaned_children.untracked) {
      const procName = item.process_name ? `  ${item.process_name}` : "";
      const started = item.started_at ? `  started ${item.started_at}` : "";
      lines.push(
        `  pid ${item.pid}  untracked  ppid ${item.ppid}${procName}${started}  ${oneLine(item.command)}`.trimEnd(),
      );
    }
    for (const item of descList) {
      const procName = item.process_name ?? UNKNOWN_VALUE;
      const started = item.started_at ?? item.pid_start ?? UNKNOWN_VALUE;
      lines.push(
        `  pid ${item.pid}  descendant  ${procName}  started ${started}  ${oneLine(item.command ?? "")}`.trimEnd(),
      );
    }
  }

  if ((report.orphan_recovery?.total_events ?? 0) > 0 || (report.orphan_recovery?.cards?.length ?? 0) > 0) {
    const rec = report.orphan_recovery;
    lines.push(
      `orphan-rec  ${rec.total_events} event(s) ` +
        `(recovered ${rec.recovered}, settled ${rec.settled}, escalated ${rec.escalated}` +
        (rec.skipped_pid_mismatch > 0 ? `, pid-mismatch ${rec.skipped_pid_mismatch}` : "") +
        (rec.survivors > 0 ? `, survivors ${rec.survivors}` : "") +
        ")",
    );
    for (const ev of rec.recent.slice(0, 5)) {
      const pidText = ev.pid === null || ev.pid === undefined ? "?" : String(ev.pid);
      lines.push(
        `  ${ev.card ?? "?"}  ${ev.action}  pid ${pidText}  ${ev.signal_path ?? "none"}  ` +
          `${ev.recovery_count ?? 0}/${ev.max_recoveries ?? rec.max_orphan_recoveries}  ` +
          `${ev.at ?? ""}  ${oneLine(ev.reason ?? "")}`.trimEnd(),
      );
    }
  }

  lines.push(`stuck       ${report.stuck_cards.total} card(s): ${report.stuck_cards.in_progress.length} in_progress`);
  for (const card of report.stuck_cards.in_progress) {
    const why =
      card.reason === "stale"
        ? `stale ${minutes(card.age_ms)} > ${minutes(card.threshold_ms)}`
        : `heartbeat-unreadable (${card.detail ?? UNKNOWN_VALUE})`;
    lines.push(`  ${card.ref}  in_progress  ${why}  ${card.title ?? ""}`.trimEnd());
  }

  if (report.stalls.total > 0) {
    lines.push(
      `stalls      ${report.stalls.total} card(s) marked by the watchdog — the card trail says why`,
    );
    for (const card of report.stalls.cards) {
      lines.push(
        `  ${card.ref}  ${card.reason}  ${card.status ?? "?"}  ${minutes(card.age_ms ?? 0)}` +
          `${card.paths.length === 0 ? "" : `  ${card.paths.join(", ")}`}  ${card.title ?? ""}`.trimEnd(),
      );
    }
  }

  if (report.undispatched_claims.total > 0) {
    lines.push(
      `undispatched ${report.undispatched_claims.total} card(s): a stale claim with no pending/processing handoff row`,
    );
    for (const card of report.undispatched_claims.cards) {
      const row = card.queue_row;
      const queueText =
        row === null
          ? "no queue row"
          : `queue ${row.status ?? "?"} after ${row.attempts ?? "?"} attempt(s), ` +
            `${row.recoveries ?? "?"} recovery(ies), retry_at ${row.retry_at ?? "null"}`;
      lines.push(`  ${card.ref}  ${queueText}  ${card.title ?? ""}`.trimEnd());
    }
  }

  const loopKinds = [
    ["rework", report.looping.rework_rounds.length],
    ["review-reopen", report.looping.review_reopens.length],
    ["dispatch", report.looping.dispatch_retries.length],
    ["subagent", report.looping.subagent_failures.length],
    ["deferred", report.looping.deferrals.length],
    ["held", report.looping.held.length],
    ["awaiting", report.looping.awaiting.length],
    ["question-lane", report.looping.question_lane.length],
    ["unowned", report.looping.unowned.length],
    ["orphaned", report.looping.orphaned.length],
    ["landing", report.looping.landing_conflicts.length],
  ];
  const loopListed = loopKinds.reduce((sum, [, count]) => sum + count, 0);
  lines.push(
    `looping     ${report.looping.total} card(s) — ${loopKinds
      .map(([name, count]) => `${name} ${count}`)
      .join(", ")}` + (loopListed > report.looping.total ? " (a card can appear in more than one list)" : ""),
  );
  lines.push(
    `cycles      ${report.cycles.terminal} terminal, ${report.cycles.settled} settled, ` +
      `${report.cycles.needs_human} need a human, ${report.cycles.in_flight} in flight`,
  );

  // Why `poll: 0 action(s)` — and which `todo` cards are held by open
  // dependencies even when other cards are dispatchable (TP-0859).
  if (report.dispatch.checked !== true) {
    lines.push(
      `dispatch    not checked${report.dispatch.reason === null ? "" : ` (${report.dispatch.reason})`}`,
    );
  } else {
    const inactive = Array.isArray(report.dispatch.inactive_projects) ? report.dispatch.inactive_projects : [];
    const dispatchRoots = Array.isArray(report.dispatch.roots) ? report.dispatch.roots : [];
    const dispatchBlocked = Array.isArray(report.dispatch.blocked) ? report.dispatch.blocked : [];
    if (report.dispatch.candidates > 0) {
      const blockedSuffix =
        report.dispatch.explained && dispatchRoots.length > 0
          ? ` — ${dispatchBlocked.length} blocked by ${dispatchRoots.length} root card(s)`
          : inactive.length > 0
            ? ` — ${inactive.reduce((sum, p) => sum + p.todo, 0)} todo card(s) in paused/archived project(s)`
            : "";
      lines.push(
        `dispatch    ${report.dispatch.candidates} dispatchable (${report.dispatch.todo} todo card(s))${blockedSuffix}`,
      );
    } else {
      const reasonSuffix =
        report.dispatch.explained && dispatchRoots.length > 0
          ? ` — held by ${dispatchRoots.length} root card(s)`
          : inactive.length > 0
            ? ` — ${inactive.reduce((sum, p) => sum + p.todo, 0)} todo card(s) in paused/archived project(s)`
            : " — no todo card waits on an open dependency";
      lines.push(
        `dispatch    0 dispatchable (${report.dispatch.todo} todo card(s))${reasonSuffix}`,
      );
    }
    for (const project of inactive) {
      lines.push(
        `  project ${project.id}  ${project.status}  holds ${project.todo} todo card(s)`,
      );
    }
    for (const root of dispatchRoots) {
      const hint =
        root.status === STATUS_CANCELED
          ? " — remove the `blocks` edge or reopen"
          : "";
      lines.push(
        `  ${root.ref ?? root.id ?? "?"}  ${root.status ?? UNKNOWN_VALUE}  ` +
          `holds ${root.blocks.length} todo card(s)${hint}`,
      );
    }
    for (const card of dispatchBlocked) {
      const roots =
        card.roots.map((root) => `${root.ref ?? root.id ?? "?"} ${root.status ?? UNKNOWN_VALUE}`).join(", ") ||
        "an unreadable dependency";
      lines.push(`  ${card.ref}  todo  blocked by ${roots}  ${card.title ?? ""}`.trimEnd());
    }
    if (report.dispatch.truncated) {
      lines.push(
        `  (dependency walk stopped at ${DISPATCH_EXPLAIN_MAX_READS} card(s); more may be blocked)`,
      );
    }
  }
  if (report.blocked_cards.length > 0) {
    lines.push(`blocked     ${report.blocked_cards.length} card(s) parked for a human`);
    for (const card of report.blocked_cards) {
      const reasonTag = card.blocked_reason ? `blocked/${card.blocked_reason}` : "blocked/unspecified";
      const ageTag = card.age_ms === null || card.age_ms === undefined ? "" : `  ${minutes(card.age_ms)}`;
      lines.push(
        `  ${card.ref}  ${reasonTag}  ${card.hold_code ?? "no loop_hold_code"}${ageTag}  ${card.title ?? ""}`.trimEnd(),
      );
    }
  }
  if (report.evolutions.total > 0) {
    lines.push(`evolutions  ${report.evolutions.total}`);
    for (const item of report.evolutions.items) {
      const parts = [
        item.ref,
        item.status ?? "?",
        `round ${item.round}/${item.max_rounds}`,
        `slice ${item.slice_rounds}`,
      ];
      if (item.checkpoint !== null) {
        parts.push(`checkpoint r${item.checkpoint.round} ${item.checkpoint.decision ?? "?"}`);
      }
      if (item.hold !== null) {
        // A code survives the person's release as audit; only a card no later
        // move released is currently held.
        parts.push(
          `${item.released ? "released" : "hold"} ${item.hold.code}` +
            (item.hold.round === null ? "" : ` r${item.hold.round}`) +
            (item.hold.e_code === null ? "" : ` ${item.hold.e_code}`),
        );
      }
      if (item.digest !== null) {
        parts.push(
          `digest ${item.digest.met} met / ${item.digest.partial} partial / ${item.digest.not_met} not_met`,
        );
        if (item.digest.metric !== null) parts.push(`metric ${item.digest.metric}`);
        parts.push(`must-fix ${item.digest.must_fix.length}`);
      }
      parts.push(
        `increments ${item.increment.attached} now` +
          (item.history === null ? " / history unreadable" : ` / ${item.history.total} history`),
      );
      if (item.draft) parts.push("DRAFT");
      if (item.stopped) parts.push("STOPPED");
      if (item.no_done) parts.push("NO DONE");
      if (item.orphans.length > 0) {
        parts.push(`ORPHAN ${item.orphans.map((orphan) => orphan.ref ?? "?").join(",")}`);
      }
      lines.push(`  ${parts.join("  ")}  ${item.title ?? ""}`.trimEnd());
      for (const text of item.unmet.slice(0, 3)) lines.push(`    unmet: ${text}`);
      if (item.unmet.length > 3) lines.push(`    unmet: (+${item.unmet.length - 3} more)`);
    }
  }
  if (report.claim_refusals.length > 0) {
    lines.push(`claims      ${report.claim_refusals.length} card(s) with refused claims`);
  }
  if (report.workflow_actions.length > 0) {
    lines.push(`workflow    ${report.workflow_actions.length} failing workflow action(s)`);
  }
  for (const card of report.looping.rework_rounds) {
    const age = card.age_ms === null ? "?" : minutes(card.age_ms);
    lines.push(
      `  ${card.ref}  rework  round ${card.round}  ${card.status ?? "?"}  ${age}` +
        `${isContainer(card) ? `  [${card.kind}]` : ""}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  for (const card of report.looping.review_reopens) {
    const age = card.age_ms === null ? "?" : minutes(card.age_ms);
    lines.push(
      `  ${card.ref}  review-reopen  retries ${card.retries}  own round ${card.own_round}` +
        `  audits ${card.audited_round ?? "?"}  ${card.status ?? "?"}  ${age}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  for (const card of report.looping.dispatch_retries) {
    const last = card.last_status === null ? "" : `, last ${card.last_status}`;
    const detail = oneLine(card.last_error);
    lines.push(
      `  ${card.ref}  dispatch  ${card.rows} handoff(s) (${card.failed} failed${last})` +
        `  ${card.status ?? "?"}${detail === "" ? "" : `  ${detail}`}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  for (const card of report.looping.subagent_failures) {
    const detail = oneLine(card.last_result);
    lines.push(
      `  ${card.ref}  subagent  ${card.failures} failure(s)` +
        `  ${card.status ?? "?"}${detail === "" ? "" : `  ${detail}`}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  for (const card of report.looping.deferrals) {
    const detail = oneLine(card.reason);
    lines.push(
      `  ${card.ref}  deferred  ${card.count}x  ${card.code ?? "?"}` +
        `  ${card.status ?? "?"}${detail === "" ? "" : `  ${detail}`}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  for (const card of report.looping.held) {
    const age = card.age_ms === null ? "?" : minutes(card.age_ms);
    lines.push(
      `  ${card.ref}  held  ${card.code}${card.e_code === null ? "" : ` ${card.e_code}`}` +
        `  round ${card.round ?? "?"}  blocked ${age}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  for (const card of report.looping.awaiting) {
    const age = card.age_ms === null ? "?" : minutes(card.age_ms);
    lines.push(
      `  ${card.ref}  awaiting  ${card.reason ?? "?"}  ${age}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  for (const card of report.looping.question_lane) {
    const detail = oneLine(card.last_error);
    lines.push(
      `  ${card.ref}  ${card.lane}-lane  ${card.rows} row(s), ${card.attempts} attempt(s)` +
        `${detail === "" ? "" : `  ${detail}`}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  for (const card of report.looping.unowned) {
    const age = card.age_ms === null ? "?" : minutes(card.age_ms);
    lines.push(`  ${card.ref}  unowned  ${age}  ${card.title ?? ""}`.trimEnd());
  }
  for (const card of report.looping.orphaned) {
    const age = card.age_ms === null ? "?" : minutes(card.age_ms);
    const recTag =
      Number(card.orphan_recoveries ?? 0) > 0
        ? `  recoveries ${card.orphan_recoveries}/${card.max_orphan_recoveries ?? "?"}`
        : "";
    lines.push(
      `  ${card.ref ?? "?"}  orphaned  pid ${card.pid}  ${age} > ${minutes(card.bound_ms)}` +
        `${recTag}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  for (const card of report.looping.landing_conflicts) {
    const age = card.age_ms === null ? "?" : minutes(card.age_ms);
    lines.push(
      `  ${card.ref}  landing  ${card.conflicts} round(s), last r${card.last_round}` +
        `  ${card.status ?? "?"}  ${age}  ${card.title ?? ""}`.trimEnd(),
    );
  }
  if (report.workspaces.stale.length > 0) {
    lines.push(
      `workspaces  ${report.workspaces.stale.length} stale record(s) for non-terminal cards ` +
        "— the tree and branch are both gone",
    );
    for (const record of report.workspaces.stale) {
      lines.push(
        `  ${record.ref}  r${record.round ?? "?"}  ${record.branch ?? "?"}  ${record.path ?? ""}`.trimEnd(),
      );
    }
  }

  const oldest = report.waiting.in_review.reduce(
    (max, card) => (card.age_ms !== null && (max === null || card.age_ms > max) ? card.age_ms : max),
    null,
  );
  lines.push(
    `waiting     ${report.waiting.total} in_review` +
      (oldest === null ? "" : ` (oldest ${minutes(oldest)})`) +
      " — age only; review aging is the workflow pass's",
  );
  for (const card of report.waiting.in_review) {
    const age = card.age_ms === null ? "?" : minutes(card.age_ms);
    lines.push(
      `  ${card.ref}  in_review  ${age}${card.review ? "  [review]" : ""}  ${card.title ?? ""}`.trimEnd(),
    );
  }

  if (report.review_unapplied.total > 0) {
    lines.push(
      `unapplied   ${report.review_unapplied.total} review card(s): a report is delivered ` +
        "but the loop has not applied it",
    );
    for (const card of report.review_unapplied.cards) {
      const age = card.age_ms === null ? "?" : minutes(card.age_ms);
      lines.push(
        `  ${card.ref}  in_review  round ${card.round ?? "?"}  ${age}  ` +
          `original ${card.original ?? "?"}  ${card.title ?? ""}`.trimEnd(),
      );
    }
  }

  if (report.blocked_acceptance.total > 0) {
    lines.push(
      `blocked     ${report.blocked_acceptance.total} accepted but still in_review ` +
        "— the board refused the close",
    );
    for (const card of report.blocked_acceptance.cards) {
      const age = card.age_ms === null ? "?" : minutes(card.age_ms);
      lines.push(
        `  ${card.ref}  in_review  round ${card.round ?? "?"}  ${age}  ` +
          `[${card.accepted_by}]  ${card.title ?? ""}`.trimEnd(),
      );
    }
  }

  if (report.unlanded.total > 0) {
    lines.push(
      `unlanded    ${report.unlanded.total} done card(s) whose branch is not merged ` +
        "— `done` is the board's answer, not git's",
    );
    for (const card of report.unlanded.cards) {
      lines.push(
        `  ${card.ref}  done  ${card.branch}${card.path === null ? "" : `  ${card.path}`}  ` +
          `${card.title ?? ""}`.trimEnd(),
      );
    }
  }

  if (report.landing_blocked.total > 0) {
    lines.push(
      `landing_blocked ${report.landing_blocked.total} card(s) — the project checkout must be ` +
        "cleaned by a human before the acceptance can land",
    );
    for (const card of report.landing_blocked.cards) {
      // A conflict names its files in `conflicts`; a dirty checkout in `dirty`.
      const files = card.dirty.length === 0 ? card.conflicts : card.dirty;
      const detail = files.length === 0 ? "(git named no files)" : files.join(", ");
      lines.push(
        `  ${card.ref}  ${card.code ?? "?"}  ${card.project_dir ?? "?"}  ${detail}  ${card.title ?? ""}`.trimEnd(),
      );
    }
  }

  // Informational only: the project chose to version the loop's process
  // directory. It never blocks a landing and is never a hold.
  for (const project of report.runtime_tracked ?? []) {
    lines.push(
      `runtime tracked  ${project.project}  ${project.count} path(s) under .meerkat/  ` +
        `${project.paths.slice(0, 3).join(", ")}${project.capped ? " …" : ""}`,
    );
  }

  lines.push(`errors      ${report.errors.length === 0 ? "none" : report.errors.join("; ")}`);
  lines.push(
    `attention   ${report.attention ? `yes — ${report.attention_reasons.join("; ")}` : "no"}`,
  );
  return lines.join("\n");
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @param {object} [deps]
 * @param {{out?: Function, err?: Function}} [io]
 * @returns {Promise<number>}
 */
export async function main(argv, env = process.env, deps = {}, io = {}) {
  const writeOut = io.out ?? ((text) => process.stdout.write(text));
  const writeErr = io.err ?? ((text) => process.stderr.write(text));
  const json = argv.includes("--json");

  let opts;
  try {
    opts = parseArgs(
      argv.filter((arg) => arg !== "--json"),
      env,
    );
  } catch (error) {
    writeErr(`doctor: ${error.message}\n`);
    return CLI_EXIT.VALIDATION;  }
  if (opts.help) {
    writeOut(`${USAGE}\n`);
    return 0;
  }

  let report;
  try {
    report = doctorReport(opts, env, deps);
  } catch (error) {
    writeErr(`doctor: ${error.message}\n`);
    return 1;
  }
  writeOut(`${json ? JSON.stringify(report, null, 2) : humanReport(report)}\n`);
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
