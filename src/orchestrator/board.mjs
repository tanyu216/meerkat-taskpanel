#!/usr/bin/env node
/**
 * The real board I/O behind the deterministic passes.
 *
 * `runners.mjs` holds the injected-dependency passes; this module wires them to
 * `taskctl` and the loop's own files. Only the entries import it.
 */

import { dirname } from "node:path";

import {
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  BOARD_ACTOR_ID, ROUTE_UNASSIGNED_MS, SYSTEM_KIND, UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { buildDecisionPacket } from "../foundation/decision-packet.mjs";
import { evolutionFactsOf } from "../foundation/evolution-facts.mjs";
import { markerMatches } from "../foundation/handoff-round.mjs";
import { QUEUE_KIND, QUEUE_STATUS, statePathsForDir } from "../foundation/loop-state.mjs";
import {
  ACCEPTANCE_MODE,
  COMMENT_KIND,
  INTAKE_STATUS,
  RELATION_TYPE,
  REVIEW_CARD_LABEL,
  ROLE_LANE,
  TASK_KIND,
} from "../foundation/board-vocabulary.mjs";
import { resolveWakeTarget } from "../foundation/project-dir.mjs";
import { loadRoles } from "../foundation/roles.mjs";
import { planStrandedTodoAlerts } from "../foundation/scheduling.mjs";
import { reviewIdentityOf } from "../foundation/review-identity.mjs";
import { isContainer } from "../foundation/task-kind.mjs";
import {
  BOARD_CARD_ID,
  MECHANISM,
  buildSlaAlert,
  inspectorLivenessDetection,
  pruneSlaLedger,
} from "../foundation/sla-patrol.mjs";

import { readDeferralLedger } from "./deferrals.mjs";
import { requestInterrupt } from "./interrupts.mjs";
import { readLandingHoldLedger } from "./landing-holds.mjs";
import { readLedger } from "./ledger.mjs";
import { enqueueCard, readCards, readJsonFile } from "./queue.mjs";
import {
  landingHoldActive,
  landingHoldApplies,
  landingHoldClearedNote,
  landingHoldCommentBody,
  landingHoldCommentKey,
  clearLandingHold,
  markLandingHoldNotified,
  recordLandingHold,
} from "./landing-holds.mjs";
import { newestQuestion, questionOpen } from "./questions.mjs";
import {
  findWorkspace,
  landWorkspace,
  laneTip,
  readWorkspaceRegistry,
  resolveLane,
} from "./workspace.mjs";
import { notifySlaAlerts, runWorkflowTick, notifyReal } from "./runners.mjs";
import {
  loadSlaLedger,
  readPeerMarker,
  runCli,
  saveLastOk,
  saveSlaLedger,
} from "./runtime.mjs";

/**
 * The `issue create` argv for one review card.
 *
 * `review_of` / `review_round` are declared create fields: the board resolves
 * them and mirrors the meta keys itself. Do not write those meta keys here.
 */
/**
 * A board refusal, keeping the code and the item list the loop classifies on.
 *
 * `runCli` reads the whole error envelope; every seam used to forward only the
 * message, so the executor's `err.code` was always `undefined` and the codes it
 * branches on (`EXPECTED_ACCEPTANCE_SKIP_CODES`, ACCEPTANCE_INCOMPLETE) could
 * never match. The readable `error` stays first: callers log it verbatim.
 */
export function boardRefusal(read) {
  if (!read || read.error === undefined) return read;
  return {
    ok: false,
    error: read.error,
    ...(typeof read.code === "string" ? { code: read.code } : {}),
    ...(read.details === undefined ? {} : { details: read.details }),
    ...(read.hint === undefined ? {} : { hint: read.hint }),
  };
}

/**
 * A `--name=value` argv pair, for a free-text value.
 *
 * The space form is ambiguous to the tokenizer: it cannot know that a flag
 * takes a value until the command is known, so a value that itself starts with
 * `--` is read as a new flag and the option is left valueless (TP-0397 — a
 * frozen acceptance item may start with `--`, and TP-0401 — so may a title,
 * description, target or idempotency key). The `=` form binds everything after
 * it, dashes included.
 */
function optionArg(flag, value) {
  return `${flag}=${String(value)}`;
}

export function reviewCreateArgs(action) {
  return [
    "issue", "create",
    "--project", String(action.project_id ?? ""),
    // ADR 0014 — a review is its own kind. The marker is still what the
    // resolver resolves; `review` is the word the loop states.
    "--kind", TASK_KIND.REVIEW,
    optionArg("--title", action.title),
    // The description rides stdin (`--description-file -`, TP-0563); the seam
    // pipes `action.description` as the spawned CLI's input.
    "--description-file", "-",
    "--assignee", action.reviewer,
    // ADR 0041 — no `--assignee-kind`: a hard-coded `agent` would override the
    // CLI's catalog derivation and record the category where the reviewer
    // role's single platform is known.
    "--label", REVIEW_CARD_LABEL,
    // 0038 — a review card is flow B and is never itself reviewed.
    "--acceptance-mode", ACCEPTANCE_MODE.OFF,
    "--meta", "flow=B",
    // A delta review has its own scope and audit anchors; the review identity
    // fields (`review_of`/`review_round`) stay declared flags, never meta.
    ...Object.entries(action.meta ?? {})
      .filter(
        ([key]) =>
          !["flow", "review_of", "review_of_id", "review_round"].includes(String(key)),
      )
      .flatMap(([key, value]) => ["--meta", `${key}=${value}`]),
    "--review-of", action.original_ref,
    "--review-round", String(action.round),
    optionArg("--target", action.target),
    optionArg("--idem", action.idem),
    ...action.acceptance.map((text) => optionArg("--acceptance", text)),
  ];
}

/** The `issue update` argv that appends acceptance items to a card. */
export function appendAcceptanceArgs(ref, items) {
  return [
    "issue", "update", String(ref),
    ...items.map((item) => optionArg("--acceptance", item)),
  ];
}

/** The `issue create` argv for one landing-resolution card. */
export function resolutionCreateArgs(action) {
  return [
    "issue", "create",
    "--project", String(action.project_id ?? ""),
    "--kind", TASK_KIND.TASK,
    "--title", action.title,
    // The description rides stdin (`--description-file -`, TP-0563).
    "--description-file", "-",
    ...(typeof action.assignee_id === "string" && action.assignee_id !== ""
      ? ["--assignee-id", action.assignee_id]
      : []),
    // A resolution is a loop artifact: no review of its own, no landing.
    "--acceptance-mode", ACCEPTANCE_MODE.OFF,
    ...Object.entries(action.meta ?? {}).flatMap(([key, value]) => [
      "--meta",
      `${key}=${value}`,
    ]),
    "--target", action.target,
    "--idem", action.idem,
  ];
}

/** A non-empty trimmed string, or `null`. */
function textOf(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Every `in_progress` card whose newest agent question nobody has answered.
 *
 * The question lane's input. A review card is skipped (a reviewer never asks)
 * and so is an epic (it is not a worker's card). The read is bounded by
 * `--board-limit`; one card whose comments cannot be read is logged and
 * skipped, not fatal.
 *
 * @param {object} opts
 * @param {(message: string) => void} log
 * @param {Function} [run] the `runCli` seam, injectable for tests
 * @returns {{ok: boolean, rows: object[], error: string|null}}
 */
export function readOpenQuestions(opts, log, run = runCli) {
  const agent = Array.isArray(opts.agents) && opts.agents.length > 0 ? opts.agents[0] : null;
  if (agent === null) return { ok: false, rows: [], error: "no agent configured" };
  const read = run(opts, agent, [
    "issue",
    "list",
    "--status",
    STATUS_IN_PROGRESS,
    "--limit",
    String(opts.boardLimit),
  ]);
  if (!read.ok) {
    log(`question lane: issue list failed: ${read.error}`);
    return { ok: false, rows: [], error: read.error };
  }
  const tasks = Array.isArray(read.data?.tasks) ? read.data.tasks : [];
  const rows = [];
  for (const task of tasks) {
    if (isContainer(task)) continue;
    // A review card has no question lane of its own; the one identity reader
    // agrees with the workflow and the SLA patrol on what "is a review" means.
    if (reviewIdentityOf(task).isReview) continue;
    const project = textOf(task?.project_id ?? task?.project);
    const ref = textOf(task?.identifier);
    if (project === null || ref === null) continue;

    const comments = run(opts, agent, ["comment", "list", ref, "--limit", "20"]);
    if (!comments.ok) {
      log(`question lane: ${ref} comments unreadable: ${comments.error}`);
      continue;
    }
    const list = Array.isArray(comments.data?.comments) ? comments.data.comments : [];
    const question = newestQuestion(list);
    // A director `note` alone does not settle: the card must be released
    // (`questionOpen` reads the status change, not the prose). A human answer
    // on an `in_progress` card also stays open — the card still owes a release.
    if (!questionOpen(task, question)) continue;

    rows.push({
      ref,
      project,
      agent: textOf(task?.assignee?.display_name) ?? textOf(task?.assignee?.id) ?? agent,
      question_id: textOf(question?.id) ?? `${ref}:${String(question?.created_at ?? "")}`,
      body: String(question?.body ?? ""),
      asked_at: textOf(question?.created_at),
    });
  }
  return { ok: true, rows, error: null };
}

/**
 * The director's routing input: `todo` cards with no assignee, past the 30-minute
 * window. An epic is excluded (it is not claimable), and a card without a
 * readable timestamp is skipped rather than guessed. Bounded by `--board-limit`.
 *
 * @param {object} opts
 * @param {(message: string) => void} log
 * @param {Function} [run] the `runCli` seam, injectable for tests
 * @param {() => number} [now]
 * @returns {{ok: boolean, rows: object[], error: string|null}}
 */
export function readUnownedTodos(opts, log, run = runCli, now = Date.now) {
  const agent = Array.isArray(opts.agents) && opts.agents.length > 0 ? opts.agents[0] : null;
  if (agent === null) return { ok: false, rows: [], error: "no agent configured" };
  const read = run(opts, agent, [
    "issue",
    "list",
    "--status",
    STATUS_TODO,
    "--limit",
    String(opts.boardLimit),
  ]);
  if (!read.ok) {
    log(`route lane: issue list failed: ${read.error}`);
    return { ok: false, rows: [], error: read.error };
  }
  const tasks = Array.isArray(read.data?.tasks) ? read.data.tasks : [];
  const rows = [];
  for (const task of tasks) {
    if (isContainer(task)) continue;
    const assignee = task?.assignee;
    const assigned = textOf(assignee?.id) ?? textOf(assignee?.display_name);
    if (assigned !== null) continue;
    const ref = textOf(task?.identifier);
    const project = textOf(task?.project_id ?? task?.project);
    if (ref === null || project === null) continue;
    const stamp = Date.parse(String(task?.updated_at ?? task?.created_at ?? ""));
    if (!Number.isFinite(stamp) || now() - stamp < ROUTE_UNASSIGNED_MS) continue;
    rows.push({
      ref,
      project,
      title: textOf(task?.title) ?? "",
      updated_at: textOf(task?.updated_at) ?? textOf(task?.created_at),
    });
  }
  return { ok: true, rows, error: null };
}

/**
 * The intake lane's input: every request still waiting for a decision, oldest
 * first. The read is bounded by `--board-limit`. The caller routes each row on
 * the host that carries its project; a row no host routes is settled `failed`
 * after the routing window (`runIntakeTick`), so this read is not scoped to the
 * local map — a request for another machine's project has to stay visible to
 * the supervisor here until it is routed or refused.
 *
 * @param {object} opts
 * @param {(message: string) => void} log
 * @param {Function} [run] the `runCli` seam, injectable for tests
 * @returns {{ok: boolean, rows: object[], error: string|null}}
 */
export function readPendingIntake(opts, log, run = runCli) {
  const agent = Array.isArray(opts.agents) && opts.agents.length > 0 ? opts.agents[0] : null;
  if (agent === null) return { ok: false, rows: [], error: "no agent configured" };
  const read = run(opts, agent, [
    "intake",
    "list",
    "--status",
    INTAKE_STATUS.PENDING,
    "--limit",
    String(opts.boardLimit),
    "--json",
  ]);
  if (!read.ok) {
    log(`intake lane: intake list failed: ${read.error}`);
    return { ok: false, rows: [], error: read.error };
  }
  const requests = Array.isArray(read.data?.requests) ? read.data.requests : [];
  const rows = [];
  for (const request of requests) {
    const id = textOf(request?.id);
    const project = textOf(request?.project_id);
    const text = textOf(request?.text);
    if (id === null || project === null || text === null) continue;
    rows.push({
      id,
      project,
      text,
      requested_by: textOf(request?.created_by) ?? null,
      created_at: textOf(request?.created_at) ?? null,
    });
  }
  return { ok: true, rows, error: null };
}

/** How far back an accepted producer card is worth an automatic triage. */
const HANDOFF_TRIAGE_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The accepted producer cards a required handoff is judged over: `done`
 * non-archived by default, carrying `meta.stage_handoff=required`.
 *
 * This is the scoped terminal read both readers need — the director's triage
 * lane and the doctor's `handoff_unconsumed` finding. It is not a whole-board
 * terminal page: the `meta` filter names the only cards the judgement can be
 * about, so the set is bounded by work that asked for a decision.
 *
 * @param {object} opts
 * @param {(message: string) => void} log
 * @param {{includeArchived?: boolean}} [options]
 * @param {Function} [run] the `runCli` seam, injectable for tests
 * @returns {{ok: boolean, tasks: object[], total: number|null, truncated: boolean, error: string|null, code?: string}}
 */
export function readHandoffCards(opts, log, options = {}, run = runCli) {
  const agent = Array.isArray(opts.agents) && opts.agents.length > 0 ? opts.agents[0] : null;
  if (agent === null) {
    return { ok: false, tasks: [], total: null, truncated: false, error: "no agent configured" };
  }
  const read = run(opts, agent, [
    "issue",
    "list",
    "--status",
    STATUS_DONE,
    "--meta",
    "stage_handoff=required",
    ...(options.includeArchived === true ? ["--include-archived"] : []),
    "--limit",
    String(opts.boardLimit),
  ]);
  if (!read.ok) {
    return {
      ok: false,
      tasks: [],
      total: null,
      truncated: false,
      error: read.error,
      ...(read.code ? { code: read.code } : {}),
    };
  }
  const tasks = Array.isArray(read.data?.tasks) ? read.data.tasks : [];
  const total = Number(read.data?.total);
  const known = Number.isFinite(total) ? total : null;
  return {
    ok: true,
    tasks,
    total: known,
    truncated: known === null ? tasks.length >= Number(opts.boardLimit) : tasks.length < known,
    error: null,
  };
}

/**
 * The triage lane's input: accepted producer cards whose required handoff has
 * no decision for the current delivery round.
 *
 * `meta` and `delivery_round` are on the `issue list` projection; the decision
 * itself is read by the director at turn time, so this stays one bounded read.
 * The round comparison matters because `--meta` stores strings while
 * `delivery_round` is a number.
 *
 * @param {object} opts
 * @param {(message: string) => void} log
 * @param {Function} [run] the `runCli` seam, injectable for tests
 * @param {() => number} [now]
 * @returns {{ok: boolean, rows: object[], truncated: boolean, error: string|null}}
 */
export function readHandoffTriage(opts, log, run = runCli, now = Date.now) {
  const read = readHandoffCards(opts, log, { includeArchived: true }, run);
  if (!read.ok) {
    log(`triage lane: issue list failed: ${read.error}`);
    return { ok: false, rows: [], truncated: false, error: read.error };
  }
  const tasks = read.tasks;
  const rows = [];
  for (const task of tasks) {
    if (isContainer(task)) continue;
    if (reviewIdentityOf(task).isReview) continue;
    const meta = task?.meta ?? {};
    if (textOf(meta.stage_handoff) !== "required") continue;
    const round = Number(task?.delivery_round);
    if (!Number.isFinite(round)) continue;
    if (markerMatches(meta.handoff_consumed_round, round)) continue;
    if (markerMatches(meta.handoff_declined_round, round)) continue;
    const project = textOf(task?.project_id ?? task?.project);
    const ref = textOf(task?.identifier);
    if (project === null || ref === null) continue;
    const stamp = Date.parse(String(task?.status_changed_at ?? task?.updated_at ?? ""));
    if (Number.isFinite(stamp) && now() - stamp > HANDOFF_TRIAGE_LOOKBACK_MS) continue;
    rows.push({
      ref,
      project_id: project,
      round,
      title: textOf(task?.title) ?? "",
      updated_at: textOf(task?.updated_at) ?? textOf(task?.status_changed_at),
    });
  }
  const truncated = read.truncated;
  if (truncated) log("triage lane: the accepted-card read is capped; the next pass reads again");
  return { ok: true, rows, truncated, error: null };
}

/**
 * The active-scope board read — the legacy stale-heartbeat patrol's input.
 *
 * The SLA rows come from `sla list` (the board computes them); this one read is
 * what the older per-card heartbeat alert stream (`{type: "stale" |
 * "heartbeat-unreadable", …}`) still uses, and its shape is a published
 * consumer contract.
 *
 * `--active` is the non-terminal scope: every judgement below it (heartbeats,
 * dispatch, review, looping) can only speak about live cards, so reading board
 * history is work nobody uses. `truncated` is exact — the board forwards the
 * scoped `total`, so a page that merely fills the cap is not a finding. A board
 * that does not answer `total` (an older one) keeps the old heuristic.
 */
export function readBoard(opts, log) {
  const read = runCli(opts, opts.agents[0], [
    "issue",
    "list",
    "--active",
    "--limit",
    String(opts.boardLimit),
  ]);
  if (!read.ok) {
    // A failed read is the patrol's whole signal, so it must not hide at info:
    // an operator looking at the log has to see that the board was unreadable.
    log(`patrol scan failed: ${read.error}`, { level: "error" });
    // The message and its code ride on the result too: a caller that shows the
    // report to a human (the doctor) cannot read the patrol's log.
    return { ok: false, error: read.error, ...(read.code ? { code: read.code } : {}) };
  }
  const tasks = Array.isArray(read.data?.tasks) ? read.data.tasks : [];
  const total = Number(read.data?.total);
  const known = Number.isFinite(total) ? total : null;
  return {
    ...read,
    total: known,
    truncated: known === null ? tasks.length >= opts.boardLimit : tasks.length < known,
  };
}

/**
 * The aggregate-only board read: the whole scoped set's `total`,
 * `active_total` and per-status `counts`, with no card rows in the payload.
 *
 * `--limit 0` is the honest spelling of "I want the aggregate, not a page": the
 * route computes the totals over the scope before it slices, so an inspection
 * can report the board's real size instead of the size of the page it happened
 * to receive.
 *
 * @param {object} opts
 * @param {(message: string, meta?: object) => void} log
 * @param {Function} [run] the `runCli` seam, injectable for tests
 * @returns {{ok: boolean, total: number|null, active_total: number|null, counts: Record<string, number>, error: string|null, code?: string}}
 */
export function readBoardCounts(opts, log, run = runCli) {
  const read = run(opts, opts.agents[0], ["issue", "list", "--counts", "--limit", "0"]);
  if (!read.ok) {
    log(`board counts: issue list failed: ${read.error}`, { level: "error" });
    return {
      ok: false,
      total: null,
      active_total: null,
      counts: {},
      error: read.error,
      ...(read.code ? { code: read.code } : {}),
    };
  }
  const total = Number(read.data?.total);
  const activeTotal = Number(read.data?.active_total);
  const counts = read.data?.counts;
  return {
    ok: true,
    total: Number.isFinite(total) ? total : null,
    active_total: Number.isFinite(activeTotal) ? activeTotal : null,
    counts:
      counts !== null && typeof counts === "object" && !Array.isArray(counts) ? { ...counts } : {},
    error: null,
  };
}

/**
 * How many locally named refs one batched read may carry.
 *
 * The refs come from files with retention windows (queue 24 h, ledger 7 days),
 * not from the board, so the list is bounded in practice — but it is shipped as
 * `--identifier` argv, and an unbounded list is an `E2BIG` waiting for a busy
 * team. Past the bound the read keeps the first refs and says so; a dropped ref
 * is simply "unknown", which a caller treats as "not terminal" — cleanup is
 * skipped, never wrongly performed.
 */
export const MAX_LOCAL_BOARD_REFS = 4096;

/**
 * One batched board read of the refs local files name.
 *
 * `knownTerminal` used to answer from a whole-board snapshot: the doctor read
 * every card so it could say whether a queue/ledger row belonged to a finished
 * card. The refs are already in the loop's own files, so asking the board about
 * exactly those cards is one call and no page of history.
 *
 * @param {object} opts
 * @param {string[]} refs
 * @param {(message: string, meta?: object) => void} log
 * @param {Function} [run] the `runCli` seam, injectable for tests
 * @returns {{ok: boolean, tasks: object[], requested: number, capped: boolean, error: string|null, code?: string}}
 */
export function readBoardRefs(opts, refs, log, run = runCli) {
  const unique = [...new Set(
    (Array.isArray(refs) ? refs : [])
      .map((ref) => (typeof ref === "string" ? ref.trim() : ""))
      .filter((ref) => ref !== ""),
  )].sort();
  if (unique.length === 0) {
    return { ok: true, tasks: [], requested: 0, capped: false, error: null };
  }
  const queried = unique.slice(0, MAX_LOCAL_BOARD_REFS);
  const capped = queried.length < unique.length;
  if (capped) {
    log(
      `board refs: ${unique.length} local ref(s), reading the first ${queried.length} — ` +
        "the rest stay unknown (treated as live)",
      { level: "warn" },
    );
  }
  const read = run(opts, opts.agents[0], [
    "issue",
    "list",
    ...queried.flatMap((ref) => ["--identifier", ref]),
    "--limit",
    String(queried.length),
  ]);
  if (!read.ok) {
    log(`board refs: issue list failed: ${read.error}`, { level: "error" });
    return {
      ok: false,
      tasks: [],
      requested: unique.length,
      capped,
      error: read.error,
      ...(read.code ? { code: read.code } : {}),
    };
  }
  return {
    ok: true,
    tasks: Array.isArray(read.data?.tasks) ? read.data.tasks : [],
    requested: unique.length,
    capped,
    error: null,
  };
}

/**
 * The refs the loop's own files name — the input to {@link readBoardRefs}.
 *
 * Every local record that can outlive a card names it by identifier: the handoff
 * queue (including its terminal rows, which are the cycle history the doctor
 * judges), the subagent ledger, the admission-deferral ledger, the landing-hold
 * ledger, the workspace registry, and the workflow ledger's landing-conflict
 * keys. `extraRefs` lets a caller add refs it read itself (the doctor adds the
 * `meta.review_of` mirrors of live review cards, so a review still resolves a
 * done original).
 *
 * A malformed local file yields no refs here rather than an error: the caller
 * reads the same file for its own report and is the one that surfaces the
 * problem. No refs is the conservative direction — unknown cards stay unfiltered.
 *
 * @param {string} stateDir
 * @param {string[]} [extraRefs]
 * @returns {string[]} sorted, deduped identifiers
 */
export function collectLocalBoardRefs(stateDir, extraRefs = []) {
  const refs = new Set();
  const add = (value) => {
    if (typeof value === "string" && value.trim() !== "") refs.add(value.trim());
  };
  try {
    for (const row of readCards(stateDir).value?.cards ?? []) add(row?.card);
  } catch {
    // Reported by the caller that owns the queue read.
  }
  try {
    for (const row of readLedger(stateDir).value?.subagents ?? []) add(row?.card);
  } catch {
    // Reported by the caller that owns the ledger read.
  }
  try {
    // The ledger's key is the card ref (`pruneDeferrals` judges by it); the
    // entry's own `identifier` is a mirror, and an older entry may lack it.
    for (const ref of Object.keys(readDeferralLedger(stateDir).value?.cards ?? {})) add(ref);
  } catch {
    // Reported by the caller that owns the deferral read.
  }
  try {
    for (const ref of Object.keys(readLandingHoldLedger(stateDir).value?.cards ?? {})) add(ref);
  } catch {
    // Reported by the caller that owns the hold read.
  }
  try {
    for (const record of readWorkspaceRegistry(stateDir).workspaces ?? []) add(record?.identifier);
  } catch {
    // Reported by the caller that owns the registry read.
  }
  try {
    const seen = readJsonFile(statePathsForDir(stateDir).workflowLedger, null).value?.seen;
    for (const key of Object.keys(seen ?? {})) {
      if (!key.startsWith("landing_conflict|")) continue;
      const parts = String(key).split("|");
      if (parts.length === 4) add(parts[2]);
    }
  } catch {
    // Reported by the caller that owns the workflow-ledger read.
  }
  for (const ref of extraRefs) add(ref);
  return [...refs].sort();
}

/** The shared flag projection for the two SLA reads. */
function slaArgs(opts, periodSeconds) {
  const args = [];
  // An explicit flag overrides the board's own `TASKD_SLA_PERIOD_SECONDS`; the
  // default omits it, so two inspectors with different cadences stay comparable
  // through the board's configured period.
  if (opts.patrolIntervalExplicit === true) args.push("--period", String(periodSeconds));
  if (opts.slaLeader !== null) args.push("--leader", opts.slaLeader);
  return args;
}

/** Every open SLA row the board computes. */
function readSlaAlerts(opts, periodSeconds = opts.patrolInterval) {
  // No `--limit`: the board's SLA snapshot is the rule set, not a capped page
  // (a cap cannot prove a negative predicate). `--board-limit` stays the cost
  // bound of the question/routing lane reads.
  return runCli(opts, opts.agents[0], [
    "sla",
    "list",
    ...slaArgs(opts, periodSeconds),
    "--trail-limit",
    String(opts.trailLimit),
  ]);
}

/** One card's rows — the pre-emit re-read. */
function readSlaCard(opts, ref, periodSeconds = opts.patrolInterval) {
  return runCli(opts, opts.agents[0], ["sla", "get", ref, ...slaArgs(opts, periodSeconds)]);
}

/**
 * The SLA half of a patrol pass: ask the board for the rows, add this
 * mechanism's own peer-liveness row, let `notifySlaAlerts` de-duplicate and
 * re-check, then remember what went out.
 *
 * The board computes; the loop delivers. `inspector_liveness` is the one row
 * that stays here, because it watches a marker file on this host — the board
 * cannot see it. Its parameters still come from the board's published config.
 *
 * A failed read is **not** a silent skip: the caller turns this into a failed
 * patrol (exit 1), which is the visible signal a silent inspector must produce.
 */
export async function runSlaPass(opts, log, periodSeconds = opts.patrolInterval) {
  const read = readSlaAlerts(opts, periodSeconds);
  if (!read.ok) {
    log(`patrol: SLA read failed: ${read.error}`);
    return { ok: false };
  }
  const payload = read.data ?? {};
  const config = payload.config ?? {};
  const boardPeriod = Number.isFinite(config.period_seconds) && config.period_seconds > 0
    ? config.period_seconds
    : periodSeconds;
  const alerts = Array.isArray(payload.alerts) ? [...payload.alerts] : [];
  if (!Array.isArray(payload.alerts)) {
    log("patrol: the board published no sla alerts — treating this pass as empty");
  }
  if (payload.board_truncated === true) {
    log("patrol: the board snapshot was capped — a negative row predicate may be undecidable");
  }
  if (payload.trails_truncated === true) {
    log("patrol: the board capped its trail reads — some trail-derived rows may be unverified");
  }
  for (const warning of Array.isArray(payload.warnings) ? payload.warnings : []) {
    log(`patrol: ${warning}`);
  }

  const now = new Date().toISOString();
  const peer = opts.slaPeer === null ? null : readPeerMarker(opts.slaPeer);
  const liveness = inspectorLivenessDetection({
    peerLastOkAt: peer?.lastOk ?? null,
    now,
    k: config.peer_liveness_k,
    peerPeriodMinutes: peer?.periodMinutes ?? config.peer_period_min,
    peerRequired: opts.slaPeer !== null,
  });
  if (liveness !== null) {
    const alert = buildSlaAlert({
      id: BOARD_CARD_ID,
      detection: liveness,
      periodMin: boardPeriod / 60,
      mechanism: MECHANISM,
      mechanismActor: `${opts.actorKind}/${opts.agents[0]}`,
      now,
    });
    if (alert !== null) alerts.push(alert);
  }

  const result = await notifySlaAlerts({
    alerts,
    ledger: loadSlaLedger(opts.slaLedger),
    mechanism: MECHANISM,
    mechanismActor: `${opts.actorKind}/${opts.agents[0]}`,
    recheck: (ref) => {
      const live = readSlaCard(opts, ref, boardPeriod);
      if (!live.ok) return { checked: false };
      return { checked: true, alerts: Array.isArray(live.data?.alerts) ? live.data.alerts : [] };
    },
    notify: opts.dryRun ? () => {} : notifyReal(opts, log),
    now: () => new Date().toISOString(),
    log,
  });

  if (!opts.dryRun) {
    try {
      saveSlaLedger(opts.slaLedger, pruneSlaLedger(result.ledger, { now: new Date().toISOString() }));
    } catch (err) {
      log(`patrol: could not persist the SLA ledger (${err.message}) — a duplicate is possible, a lost alert is not`);
    }
    // Written after the pass, so it means "a pass completed". A failed write is
    // logged, never fatal — the peer's watchdog is what notices. The period is
    // the *effective* one (the board may have configured it).
    try {
      saveLastOk(opts.slaLastOk, {
        mechanism: MECHANISM,
        at: new Date().toISOString(),
        actor: `${opts.actorKind}/${opts.agents[0]}`,
        periodSeconds: boardPeriod,
      });
    } catch (err) {
      log(`patrol: could not publish the liveness marker (${err.message}) — the peer's watchdog may report this mechanism silent`);
    }
  }
  const notifyConfigured = typeof opts?.notify === "string" && opts.notify.trim() !== "";
  const blockedSlaAlerts = alerts.filter((alert) => alert?.sla_row === "blocked_clarification");
  if (!notifyConfigured && blockedSlaAlerts.length > 0) {
    log(
      `patrol: no --notify configured — ${blockedSlaAlerts.length} blocked SLA alert(s) will not auto-recover without manual intervention (configure --notify or release manually)`,
      {
        level: "warn",
        event: "sla_blocked_no_notify",
        blocked_alerts: blockedSlaAlerts.length,
      },
    );
  }
  log(
    `patrol: sla ${result.alerts.length} alert(s), ${result.suppressed.length} suppressed, ` +
      `${result.dropped.length} dropped, ${result.undelivered?.length ?? 0} undelivered` +
      `${opts.slaPeer === null ? " [liveness: peer marker not configured — registered as a dependency]" : ""}`,
  );
  return { ok: true, ...result };
}

/**
 * The real-I/O half of the workflow pass. Every write goes through `taskctl`
 * as the board's own kind (`system`), under the one automation identity
 * `Board`: an automated acceptance is the board's act, not a human's and not the
 * first worker's — and not the reviewer's either, which matters because the
 * actor who wrote a verdict may not close the card it reviewed.
 */
/**
 * The `todo` cards no scan can claim, read from the board and turned into
 * workflow alerts. Two reads: the whole `todo` set — an assignee outside the scan
 * set strands a card whatever the pool policy — and, only under
 * `claim_unassigned: no`, the public pool, where being unowned is the normal
 * state rather than a defect.
 */
function strandedTodoAlerts(opts, config, invoke, log) {
  const agents = Array.isArray(opts.agents) ? opts.agents : [];
  const agent = agents[0];
  if (typeof agent !== "string" || agent === "") return [];
  const todoRead = invoke(["issue", "list", "--status", STATUS_TODO, "--limit", String(opts.boardLimit)]);
  if (!todoRead.ok) {
    log(`workflow: stranded-todo read failed (${todoRead.error ?? UNKNOWN_VALUE})`);
    return [];
  }
  const todoTasks = Array.isArray(todoRead.data?.tasks) ? todoRead.data.tasks : [];
  let unassignedPool = [];
  if (config.claimUnassigned === false) {
    const poolRead = invoke(["issue", "candidates", "--assignee", agent, "--include-unassigned"]);
    if (poolRead.ok) {
      unassignedPool = Array.isArray(poolRead.data?.candidates) ? poolRead.data.candidates : [];
    } else {
      log(`workflow: stranded-pool read failed (${poolRead.error ?? UNKNOWN_VALUE})`);
    }
  }
  const roleSet =
    opts.roles ??
    loadRoles({
      home: typeof opts.home === "string" ? opts.home : null,
      primaryKind: opts.actorKind,
      kindOrder: opts.kindOrder,
      explicitDir: opts.rolesDir ?? null,
    });
  // A reviewer-only role is in the scan set but only takes review cards. Report
  // an ordinary todo assigned to it as stranded; a role that can also work is
  // not stranded.
  const reviewerOnly = new Set(
    (roleSet?.roles ?? [])
      .filter(
        (role) =>
          Array.isArray(role.lanes) &&
          role.lanes.includes("reviewer") &&
          !role.lanes.includes(ROLE_LANE.WORKER),
      )
      .map((role) => role.agent.toLowerCase()),
  );
  const workerRoles = (roleSet?.roles ?? [])
    .filter((role) => !Array.isArray(role.lanes) || role.lanes.includes(ROLE_LANE.WORKER))
    .map((role) => role.agent);
  const workers = [
    ...new Set([
      ...workerRoles,
      ...agents.filter((name) => !reviewerOnly.has(name.toLowerCase())),
    ]),
  ];
  return planStrandedTodoAlerts({
    todoTasks,
    unassignedPool,
    workers,
    agents,
    reviewer: config.assignee,
    claimUnassigned: config.claimUnassigned,
    now: Date.now(),
  });
}

/**
 * Read the director's decision packet, best-effort (TP-0365).
 *
 * The packet is a snapshot of the round the row will decide: the card, the
 * reviewed increment and the newest review, bounded by
 * `src/foundation/decision-packet.mjs`. Every read here is optional in the
 * sense that matters — a failure logs one warning and returns `null`, and the
 * caller still enqueues the row. A missing review or increment (an empty list,
 * or round 1 where nothing has been reviewed) is not a failure.
 *
 * The increment is read by `meta.evolution_of` + the digest's round, **never**
 * by `--parent`: the reject path detaches the finished increment before it
 * dispatches the replan (`runners.mjs`).
 */
function readDecisionPacket({ invoke, log, action, ref }) {
  const omit = (where, error) => {
    log(
      `evolution decision packet omitted for ${ref} (${where}: ${error ?? UNKNOWN_VALUE}) — ` +
        "the row still enqueues",
      { level: "warn" },
    );
    return null;
  };

  const readCard = invoke(["issue", "get", ref, "--json"]);
  if (!readCard.ok) return omit("issue get", readCard.error);
  const card = readCard.data?.task;
  if (card === null || typeof card !== "object") return omit("issue get", "no task in the answer");

  // `Number(null)` is 0, which is not a round: only a positive integer names one.
  const roundOf = (value) => {
    const number = Number(value);
    return Number.isInteger(number) && number > 0 ? number : null;
  };
  const actionRound = roundOf(action?.digest?.round);
  const digestRound = actionRound ?? evolutionFactsOf(card).digest?.round ?? null;

  let increment = [];
  if (digestRound !== null) {
    const listed = invoke([
      "issue", "list",
      "--meta", `evolution_of=${ref}`,
      "--include-archived",
      "--json",
      "--limit", "100",
      "--meta", `plan_round=${digestRound}`,
    ]);
    if (!listed.ok) return omit("increment list", listed.error);
    increment = Array.isArray(listed.data?.tasks) ? listed.data.tasks : [];
  }

  const listedReviews = invoke(["issue", "list", "--review-of", ref, "--json", "--limit", "20"]);
  if (!listedReviews.ok) return omit("review list", listedReviews.error);
  const reviews = (Array.isArray(listedReviews.data?.tasks) ? listedReviews.data.tasks : []).filter(
    (task) => task !== null && typeof task === "object" && task.identifier !== undefined,
  );
  let reviewReport = null;
  if (reviews.length > 0) {
    // The newest review is the one that audits the highest round. A review task
    // with no readable round is the fallback only when nothing else qualifies.
    const newest = reviews.reduce((best, task) => {
      const round = roundOf(task.review_round);
      const bestRound = roundOf(best.review_round);
      if (round === null) return best;
      if (bestRound === null) return task;
      return round > bestRound ? task : best;
    }, reviews[0]);
    // TP-0475 — the item read carries the review card's reports, no flag needed.
    const readReview = invoke(["issue", "get", String(newest.identifier), "--json"]);
    if (!readReview.ok) return omit("review get", readReview.error);
    const reports = (Array.isArray(readReview.data?.reports) ? readReview.data.reports : []).filter(
      (report) => report !== null && typeof report === "object",
    );
    const report = reports[reports.length - 1];
    if (report !== undefined) {
      reviewReport = {
        round: roundOf(newest.review_round),
        conclusion: typeof report.conclusion === "string" ? report.conclusion : "",
      };
    }
  }

  return buildDecisionPacket({ card, action, increment, reviewReport });
}

/**
 * Enqueue one evolution decision row, with its decision packet (TP-0365).
 *
 * `invoke` is the `taskctl` seam and `resolveTarget` the project-directory
 * resolver, both injectable so this is testable without a board or a database.
 * A pending row for the same round already carrying a packet is reused instead
 * of paying the three reads again — the packet is a snapshot of that round.
 */
export function enqueueEvolutionDecision({
  stateDir,
  action,
  invoke,
  log = () => {},
  projectsJson = null,
  agent = "agent",
  resolveTarget = resolveWakeTarget,
}) {
  const decision = action?.decision === "checkpoint" ? "checkpoint" : "replan";
  const ref = String(action?.original_ref ?? "");
  const round = Number(action?.rework_round ?? action?.round ?? 1);
  const id = `${decision}:${ref}:r${round}`;
  const key = String(action?.dispatch_key ?? `${decision}|${ref}|r${round}`);
  const resolved = resolveTarget({ project: String(action?.project_id ?? ""), projectsJson });
  if (resolved?.ok !== true) {
    return { ok: false, error: resolved?.code ?? `no project directory for ${action?.project_id}` };
  }

  const queuedNow = readCards(stateDir);
  const pending =
    queuedNow.error === null
      ? queuedNow.value.cards.find(
          (row) =>
            row.id === id &&
            row.status === QUEUE_STATUS.PENDING &&
            row.decision_packet !== undefined &&
            row.decision_packet !== null,
        )
      : undefined;
  const packet =
    pending !== undefined
      ? pending.decision_packet
      : readDecisionPacket({ invoke, log, action, ref });

  const queued = enqueueCard(stateDir, {
    id,
    queue_kind: QUEUE_KIND.QUESTION,
    role: decision,
    card: ref,
    project: action?.project_id,
    // Row provenance only; the Director signs every board write as
    // `Director`, never as the first discovered role the loop scans for.
    agent,
    target_dir: resolved.dir,
    replan: decision === "replan",
    checkpoint: decision === "checkpoint",
    round,
    dispatch_key: key,
    question_id: key,
    ...(packet === null ? {} : { decision_packet: packet }),
  });
  return queued?.ok === true
    ? { ok: true, coalesced: queued.coalesced === true }
    : { ok: false, error: queued?.error ?? "enqueue failed" };
}

export async function runWorkflowPass(opts, config, log) {
  if (config.workflow !== true) return null;
  const automation = { actorKind: SYSTEM_KIND };
  // A comment's body rides stdin (`--file -` + `input`), so the seam carries
  // the same options `runCli` does (TP-0563).
  const invoke = (args, options = {}) => runCli(opts, BOARD_ACTOR_ID, args, { ...automation, ...options });

  /**
   * Put a recorded landing hold on the card trail.
   *
   * The ledger, console and doctor made the hold durable; the card itself did
   * not say why it was retrying, so a person who reads only the card saw a
   * stuck `in_review`. One `change` comment per distinct hold (the ledger's
   * `notified_key` is the dedup) and `note` when it clears. A merge conflict is
   * skipped here: the runner that records it already writes its own single
   * `change` comment naming the conflicting files (`recordLandingConflict`).
   */
  const announceLandingHold = (stateDir, ref, entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return;
    const identifier = String(ref ?? entry.identifier ?? "");
    if (identifier === "") return;
    if (String(entry.kind ?? "dirty") === "conflict") return;
    const key = landingHoldCommentKey(entry);
    if (entry.notified_key === key) return;
    const body = landingHoldCommentBody(entry);
    const wrote = invoke(["comment", "add", identifier, "--kind", COMMENT_KIND.CHANGE, "--file", "-"], { input: body });
    if (!wrote.ok) {
      // Not marked: the next tick retries the comment. The landing retry is
      // already happening; a missing comment is the failure this exists to fix.
      log(
        `workflow: could not write the landing hold comment on ${identifier} ` +
          `(${wrote.error ?? UNKNOWN_VALUE}) — the next tick retries it`,
        { level: "warn" },
      );
      return;
    }
    log(
      `workflow: landing hold (${entry.code ?? "dirty"}) written on ${identifier}'s card — ` +
        "the retry is visible without running console or doctor",
    );
    const marked = markLandingHoldNotified(stateDir, identifier, {
      round: Number(entry.round ?? 1),
      key,
    });
    if (marked.marked !== true) {
      log(
        `workflow: the landing hold comment on ${identifier} was written but not marked ` +
          `(${marked.error ?? "the hold changed"}) — a duplicate is possible`,
        { level: "warn" },
      );
    }
  };

  // One call does the board's container reconcile and returns the plan.
  const args = ["issue", "reconcile", "--workflow"];
  if (opts.dryRun) args.push("--dry-run");
  if (config.assignee !== null) args.push("--assignee", config.assignee);
  args.push("--review-aging-ms", String(config.reviewAgingMs));
  args.push("--rework-max-rounds", String(config.reworkMaxRounds));
  // ADR 0027 — the evolution defaults are resolved on the loop side and the
  // planner runs on the board, so they cross the boundary here or nowhere: a
  // card that froze no value would otherwise fall back to the code default 12.
  args.push("--evolution-slice-rounds", String(config.evolutionSliceRounds));
  args.push("--evolution-max-rounds", String(config.evolutionMaxRounds));
  args.push("--max-actions", String(config.maxActions));
  // The workflow snapshot is complete by construction (`listWorkflowSnapshot`),
  // so this pass does not carry the lane read cap.

  const planRead = invoke(args);
  const planData = planRead.ok ? planRead.data ?? {} : null;
  if (planData === null || planData.workflow === undefined || planData.workflow === null) {
    log(
      `workflow: issue reconcile --workflow returned no plan ` +
        `(${planRead.ok ? "the board did not answer with a workflow plan" : planRead.error ?? UNKNOWN_VALUE})`,
    );
    return {
      dryRun: opts.dryRun,
      actions: [],
      alerts: [],
      changes: [],
      executed: 0,
      failed: 1,
      summary: { actions: 0, alerts: 0 },
    };
  }
  log(
    `workflow: reconcile${opts.dryRun ? " (dry-run)" : ""} ${planData.scanned ?? 0} container(s), ` +
      `${Array.isArray(planData.actions) ? planData.actions.length : 0} action(s)`,
  );

  // Stranded `todo` cards ride with the board's plan: the workflow tick logs and
  // notifies every alert the same way, and the ledger de-duplicates them by state.
  const stranded = strandedTodoAlerts(opts, config, invoke, log);
  const workflowPlan = stranded.length === 0
    ? planData.workflow
    : {
        ...planData.workflow,
        alerts: [...(Array.isArray(planData.workflow.alerts) ? planData.workflow.alerts : []), ...stranded],
      };

  const result = await runWorkflowTick({
    plan: workflowPlan,
    config,
    dryRun: opts.dryRun,
    ledger: loadSlaLedger(opts.workflowLedger),
    createReview: (action) => {
      // A delta review's target is the resolution commit, which only the lane
      // can name. Resolve it here (the planner is pure) and pass it as meta; a
      // later resolution round simply has a newer tip.
      const delta = action.meta?.review_scope === "merge_resolution";
      const targetSha = delta
        ? laneTip({
            projectDir: String(action.meta?.review_project_dir ?? ""),
            branch: String(action.meta?.review_lane ?? ""),
          })
        : null;
      const enriched =
        delta && typeof targetSha === "string" && targetSha !== ""
          ? { ...action, meta: { ...(action.meta ?? {}), review_target_sha: targetSha } }
          : action;
      const read = invoke(reviewCreateArgs(enriched), { input: String(enriched.description) });
      return read.ok ? { ok: true, ref: read.data.task?.identifier ?? null } : boardRefusal(read);
    },
    createCard: (action) => {
      const read = invoke(resolutionCreateArgs(action), { input: String(action.description) });
      return read.ok ? { ok: true, ref: read.data.task?.identifier ?? null } : boardRefusal(read);
    },
    assignCard: (ref, assignee) => {
      const read = invoke(["issue", "assign", ref, "--assignee", String(assignee)]);
      return read.ok ? { ok: true } : boardRefusal(read);
    },
    settle: (ref, payload) => {
      const args = ["issue", "settle", ref, "--outcome", String(payload.outcome)];
      if (typeof payload.reviewRef === "string" && payload.reviewRef !== "") {
        args.push("--review-ref", payload.reviewRef);
      }
      if (payload.meta && typeof payload.meta === "object") {
        for (const [k, v] of Object.entries(payload.meta)) {
          args.push("--meta", `${k}=${v}`);
        }
      }
      if (typeof payload.reviewNote === "string" && payload.reviewNote !== "") {
        args.push("--review-note", payload.reviewNote);
      }
      if (Array.isArray(payload.mustFix)) {
        for (const item of payload.mustFix) {
          args.push("--must-fix", String(item));
        }
      }
      const hasBody = typeof payload.body === "string" && payload.body !== "";
      if (hasBody) args.push("--file", "-");
      const read = invoke(args, hasBody ? { input: payload.body } : undefined);
      return read.ok ? { ok: true } : boardRefusal(read);
    },
    createFixChild: (action) => {
      const description =
        `Rejected by review ${action.review_ref} (round ${action.round}).\n\n${
          action.findings === "" ? "(the reviewer recorded no findings)" : action.findings
        }`;
      const read = invoke([
        "issue", "create",
        "--project", String(action.project_id ?? ""),
        "--kind", TASK_KIND.TASK,
        "--title", `Rework ${action.original_ref}: ${String(action.original_title ?? "").slice(0, 100)}`,
        // The description rides stdin (`--description-file -`, TP-0563).
        "--description-file", "-",
        ...(action.assignee_id === null ? [] : ["--assignee-id", String(action.assignee_id)]),
        // 0038 — a fix child is a loop artifact: no review, no human gate.
        "--acceptance-mode", ACCEPTANCE_MODE.OFF,
        "--meta", `rework_of=${action.original_ref}`,
        "--meta", `rework_round=${action.rework_round}`,
        "--target", `rework:${action.original_ref}:r${action.rework_round}`,
        "--idem", `loop-rework|${action.original_ref}|r${action.rework_round}`,
      ], { input: description });
      return read.ok ? { ok: true, ref: read.data.task?.identifier ?? null } : boardRefusal(read);
    },
    linkFixChild: (epicRef, childRef) => {
      const listed = runCli(opts, BOARD_ACTOR_ID, ["relation", "list", epicRef]);
      if (listed.ok && Array.isArray(listed.data.children) && listed.data.children.some((edge) => edge.target === childRef)) {
        return { ok: true };
      }
      const added = invoke(["relation", "add", epicRef, "--type", RELATION_TYPE.PARENT, "--target", childRef]);
      return added.ok ? { ok: true } : boardRefusal(added);
    },
    // ADR 0027 §6.2 — detach the finished increment before the next one is
    // created. A terminal child keeps its card, report and review; only the
    // parent edge goes, so the current increment stays ≤ fan-in and the old
    // work stays readable through `meta.evolution_of`.
    //
    // Idempotent by construction: a replayed action finds the edges already
    // gone. A read failure or a refused removal throws, and the action is
    // retried next tick — detaching twice is harmless, skipping it is not.
    detachChildren: (action) => {
      const ref = String(action.original_ref ?? "");
      const listed = invoke(["issue", "list", "--parent", ref, "--json", "--limit", "100"]);
      if (!listed.ok) return boardRefusal(listed);
      const children = Array.isArray(listed.data?.tasks) ? listed.data.tasks : [];
      const terminal = new Set(
        children
          .filter((child) => child?.status === STATUS_DONE || child?.status === STATUS_CANCELED)
          .map((child) => String(child.id ?? ""))
          .filter((id) => id !== ""),
      );
      const edges = invoke(["relation", "list", ref, "--json"]);
      if (!edges.ok) return boardRefusal(edges);
      const rows = Array.isArray(edges.data?.children) ? edges.data.children : [];
      let removed = 0;
      for (const edge of rows) {
        if (!terminal.has(String(edge?.target ?? ""))) continue;
        const gone = invoke(["relation", "remove", ref, String(edge.id)]);
        if (!gone.ok) return boardRefusal(gone);
        removed += 1;
      }
      return { ok: true, removed };
    },
    // The director's decision row for an evolution round. `(card, dispatch_key)`
    // is the queue's own idempotency key, so a replayed action coalesces onto
    // the row it already wrote, and `(ref, round)` is never planned twice.
    dispatchEvolution: (action) => {
      const stateDir = dirname(String(opts.state));
      return enqueueEvolutionDecision({
        stateDir,
        action,
        invoke,
        log,
        projectsJson: opts.projectsJson,
        agent: opts.agents?.[0] ?? "agent",
      });
    },
    move: (ref, to, options = {}) => {
      const args = ["issue", "move", ref, to];
      if (typeof options.blockedReason === "string" && options.blockedReason !== "") {
        args.push("--blocked-reason", options.blockedReason);
      }
      const read = invoke(args);
      return read.ok ? { ok: true } : boardRefusal(read);
    },
    comment: (ref, { kind, body }) => {
      const read = invoke(["comment", "add", ref, "--kind", kind, "--file", "-"], { input: body });
      return read.ok ? { ok: true } : boardRefusal(read);
    },
    setMeta: (ref, meta) => {
      // `issue meta` merges. `issue update --meta` replaces the whole object,
      // which would erase the target and review keys (the acceptance baseline is
      // a column since 0032, immune to --meta).
      const read = invoke([
        "issue", "meta", ref,
        ...Object.entries(meta).flatMap(([key, value]) => ["--meta", `${key}=${value}`]),
      ]);
      return read.ok ? { ok: true } : boardRefusal(read);
    },
    appendAcceptance: (ref, items) => {
      // Append-only and idempotent at the board: a normalised duplicate is
      // ignored, and the baseline is unlocked once the rework move has landed.
      // A reviewer's must-fix item is free text and may start with `--` too.
      const read = invoke(appendAcceptanceArgs(ref, items));
      return read.ok ? { ok: true } : boardRefusal(read);
    },
    // Acceptance lands the work *before* the card reaches `done`: the lane is
    // merged in the project's integration worktree and the integration branch
    // (`merge_ref`) advances to the merge commit. A content conflict is
    // deterministic — retrying it changes nothing — so the runner routes the
    // card back for a merge-resolution round; the environmental codes (a dirty
    // or detached checkout, a branch held by another worktree) keep the card in
    // `in_review` and retry next tick.
    land: (action) => {
      if (opts.dryRun) return { ok: true };
      const stateDir = dirname(String(opts.state));
      const identifier = String(action.original_ref ?? "");
      // The record that matters is the card's **current** delivery round, not
      // only the round the verdict audited. The planner carries it; a stale
      // action round must not accept a lane nobody reviewed.
      const round = Number(action.delivery_round ?? action.round ?? 1);
      let record = findWorkspace(stateDir, { identifier, round });
      // The registry can lose the record while the lane branch survives (the
      // cleanup race behind QT-0018). The canonical branch name is the doctor's
      // own fallback; probe it before declaring the card unlanded.
      if (
        record === null &&
        opts.workspace === "worktree" &&
        typeof action.project_id === "string" &&
        action.project_id !== ""
      ) {
        const project = resolveWakeTarget({ project: action.project_id });
        if (project.ok === true) {
          record = resolveLane({
            stateDir,
            identifier,
            round,
            title: typeof action.title === "string" ? action.title : null,
            project: action.project_id,
            projectDir: project.dir,
          });
          if (record !== null) {
            log(
              `workflow: ${identifier} r${round} had no registry record; landing the ` +
                `canonical lane branch ${record.branch}`,
            );
          }
        }
      }
      // No record: a shared-mode card, or one worked in a tree the loop did not
      // create. In worktree mode that is an *unlanded* card — say so and hold
      // it; silently moving to `done` is what made QT-0018 invisible.
      if (record === null) {
        if (opts.workspace !== "worktree") {
          // Shared mode never had a lane to merge; silence is the honest signal.
          return { ok: true, landed: false };
        }
        const project =
          typeof action.project_id === "string" && action.project_id !== ""
            ? resolveWakeTarget({ project: action.project_id })
            : null;
        const hold = recordLandingHold(stateDir, {
          identifier,
          round,
          code: "WORKSPACE_UNLANDED",
          projectDir: project?.ok === true ? project.dir : "",
          kind: "unlanded",
        });
        if (hold.ok === true) announceLandingHold(stateDir, identifier, hold.entry);
        log(
          `workflow: ${identifier} is done but has no lane record for round ${round} — ` +
            (hold.ok === true
              ? "an unlanded hold was recorded"
              : `the hold could not be recorded (${hold.error})`) +
            "; done does not imply the branch was merged",
          { level: "warn" },
        );
        return { ok: true, landed: false, code: "WORKSPACE_UNLANDED" };
      }
      // The project's own rules are read live, not frozen at admission: a
      // declared `merge_ref` names the branch acceptance must land on.
      const target = record.project ? resolveWakeTarget({ project: record.project }) : null;
      const entry = target !== null && target.ok === true ? (target.entry ?? null) : null;
      const merged = landWorkspace({
        workspace: record,
        entry,
        strategy: opts.landing ?? "integration",
        log,
      });
      // The merge commit is what makes the card landed; it is the receipt the
      // acceptance write records. A receipt is bookkeeping — never a gate.
      if (merged.ok === true) {
        // The retry is also the recovery probe: a clean target clears the hold
        // the console and the doctor were showing.
        const cleared = clearLandingHold(stateDir, action.original_ref);
        if (cleared.cleared === true) {
          log(
            `workflow: landing hold cleared for ${action.original_ref} — ${record.project_dir} ` +
              "is clean again",
          );
          // The clear is only reported when an entry existed, so a repeated
          // successful landing writes nothing. The entry is gone before the
          // write: a lost note is quieter than a duplicated one.
          const note = landingHoldClearedNote({
            identifier: action.original_ref,
            projectDir: record.project_dir,
            sha: typeof merged.sha === "string" ? merged.sha : "",
          });
          const wrote = invoke(
            ["comment", "add", String(action.original_ref), "--kind", COMMENT_KIND.NOTE, "--file", "-"],
            { input: note },
          );
          if (!wrote.ok) {
            log(
              `workflow: landing hold cleared for ${action.original_ref}, but the card note ` +
                `could not be written (${wrote.error ?? UNKNOWN_VALUE})`,
              { level: "warn" },
            );
          }
        }
        return { ok: true, sha: merged.sha };
      }
      // A dirty target checkout is the one environmental failure the loop makes
      // a durable, human-visible hold: it repeats every tick and clears by
      // itself once someone cleans the tree. `checkout` names it
      // `WORKSPACE_TARGET_DIRTY`; `integration` defers the publish as
      // `WORKSPACE_TARGET_BUSY` when the checkout holding the branch is dirty.
      // A BUSY that named no paths is a moved ref or a failed fast-forward — not
      // the checklist the human owes — so it keeps the generic retry, as do the
      // other environmental codes.
      let hold = null;
      if (merged.code === "WORKSPACE_MERGE_CONFLICT") {
        // The conflict is a state, not a retry counter: the planner creates a
        // resolution card from it. Active on sight, so the console/doctor show
        // it even before the first resolution attempt.
        hold = recordLandingHold(stateDir, {
          identifier,
          round,
          code: merged.code,
          projectDir: record.project_dir,
          conflicts: merged.conflicts ?? [],
          kind: "conflict",
        });
      } else if (landingHoldApplies(merged)) {
        hold = recordLandingHold(stateDir, {
          identifier,
          round,
          code: merged.code,
          projectDir: record.project_dir,
          dirty: merged.dirty ?? [],
        });
      }
      if (hold !== null && hold.ok !== true) {
        log(
          `workflow: could not record the landing hold for ${identifier} ` +
            `(${hold.error}) — the retry stays visible only in this log`,
          { level: "warn" },
        );
      }
      // The hold is on the card, not only in the ledger: one comment per
      // distinct hold (the conflict kind is announced by the runner instead).
      if (hold !== null && hold.ok === true) announceLandingHold(stateDir, identifier, hold.entry);
      const dirtyDetail =
        hold?.entry === undefined || hold?.entry === null || hold.entry.dirty.length === 0
          ? ""
          : ` — dirty: ${hold.entry.dirty.join(", ")}`;
      log(
        `workflow: landing ${identifier} blocked (${merged.code}: ${merged.message})` +
          `${dirtyDetail} — the runner decides whether this is a rework or a retry`,
      );
      // `step()` forwards `code`, `details` and `hint`; the conflicting paths
      // must travel inside `details` or the routing comment cannot name them.
      // `target_tip`/`lane_tip` are the anchors the delta review diffs.
      return {
        ok: false,
        error: `${merged.code}: ${merged.message}`,
        code: merged.code,
        details: {
          branch: record.branch ?? null,
          project_dir: record.project_dir ?? null,
          path: record.path ?? null,
          conflicts: merged.conflicts ?? [],
          target_tip: merged.target_tip ?? null,
          lane_tip: merged.lane_tip ?? null,
          ...(hold?.entry === undefined || hold?.entry === null
            ? {}
            : {
                dirty: hold.entry.dirty,
                conflicts: hold.entry.conflicts ?? [],
                kind: hold.entry.kind ?? "dirty",
                count: hold.entry.count,
                held: landingHoldActive(hold.entry),
              }),
        },
      };
    },
    // TP-0125 — cancelling a review card orphans the reviewer's turn. The marker
    // travels through the state directory to the pool that owns it; a dry run
    // writes nothing.
    requestInterrupt:
      opts.dryRun || typeof opts.state !== "string" || opts.state === ""
        ? null
        : (request) => requestInterrupt(dirname(String(opts.state)), request),
    notify: opts.dryRun ? () => {} : notifyReal(opts, log),
    log,
  });

  if (!opts.dryRun && typeof opts.workflowLedger === "string" && opts.workflowLedger !== "") {
    try {
      saveSlaLedger(
        opts.workflowLedger,
        pruneSlaLedger(result.ledger, { now: new Date().toISOString() }),
      );
    } catch (err) {
      log(
        `workflow: could not persist the workflow ledger (${err.message}) — ` +
          "a duplicate is possible, a lost alert is not",
      );
    }
  }

  log(
    `workflow: ${result.executed} action(s) executed, ${result.failed} failed, ` +
      `${result.blocked ?? 0} blocked, ` +
      `${result.alerts.length} alert(s)${opts.dryRun ? " (dry-run)" : ""}`,
  );
  return result;
}
