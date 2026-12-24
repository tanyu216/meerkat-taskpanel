/**
 * Leaf Board port for the orchestrator (`taskctl --json` seam).
 *
 * Owns the Board settlement readers and intake settlers that previously lived
 * inside `runtime.mjs` only to dodge the `passes <-> runners <-> board <-> session`
 * import cycle. This module is a strict acyclic leaf: it imports only
 * `src/foundation/`, `./questions.mjs`, and `./runtime.mjs#runCli` — never
 * `passes`, `runners`, `board`, or `session`.
 *
 * Callers may either bind a `createBoardPort({ opts, run, log })` instance (prod
 * uses `runCli`; tests inject an in-memory fake `run` adapter) or call the
 * standalone functions directly.
 */

import { INTAKE_STATUS } from "../foundation/board-vocabulary.mjs";
import {
  BOARD_ACTOR_ID,
  EVOLUTION_CHECKPOINT_DECISIONS,
  STATUS_DONE,
  STATUS_TODO,
  SYSTEM_KIND,
} from "../foundation/constants.mjs";
import { markerMatches } from "../foundation/handoff-round.mjs";
import {
  classifyQuestionOutcome,
  isHumanComment,
  isQuestionComment,
} from "../foundation/question-settle.mjs";

import { newestQuestion, questionOpen } from "./questions.mjs";
import { runCli } from "./runtime.mjs";

/** A non-empty trimmed string, or null. */
function trimmedText(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Decode a JSON-encoded `meta` marker (`round_plan`, `checkpoint`).
 *
 * @param {unknown} value
 * @returns {object}
 */
function metaMarkerOf(value) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string" || value.trim() === "") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** First configured agent id, or null. */
function primaryAgent(opts) {
  return Array.isArray(opts?.agents) && opts.agents.length > 0 ? opts.agents[0] : null;
}

/**
 * The live status of one card, for a retry that must not re-dispatch work the
 * worker already delivered.
 */
export function readCardForRedispatch(opts, ref, log = () => {}, run = runCli) {
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, status: null, error: "no agent configured" };
  const read = run(opts, agent, ["issue", "get", String(ref)]);
  if (!read.ok) {
    log(`redispatch check for ${ref} failed: ${read.error}`);
    return { ok: false, status: null, error: read.error };
  }
  const task = read.data?.task ?? {};
  const status = task.status;
  return {
    ok: true,
    status: typeof status === "string" ? status : null,
    meta: metaMarkerOf(task.meta),
    heartbeat_at: typeof task.heartbeat_at === "string" && task.heartbeat_at !== "" ? task.heartbeat_at : null,
    claimed_at: typeof task.claimed_at === "string" && task.claimed_at !== "" ? task.claimed_at : null,
    error: null,
  };
}

/**
 * Live card status and claim heartbeat snapshot for controlled orphan-session
 * recovery (TP-0829). Reads through `taskctl issue get`, never directly from
 * the database or HTTP API.
 *
 * @param {object} opts
 * @param {string} ref
 * @param {(line: string, meta?: object) => void} [log]
 * @param {typeof runCli} [run]
 * @returns {{
 *   ok: boolean,
 *   status: string|null,
 *   heartbeat_at: string|null,
 *   claimed_at: string|null,
 *   status_changed_at: string|null,
 *   delivery_round: number|null,
 *   blocked_reason: string|null,
 *   title: string|null,
 *   error: string|null,
 * }}
 */
export function readCardLiveness(opts, ref, log = () => {}, run = runCli) {
  const empty = (error) => ({
    ok: false,
    status: null,
    heartbeat_at: null,
    claimed_at: null,
    status_changed_at: null,
    delivery_round: null,
    blocked_reason: null,
    title: null,
    error,
  });
  const agent = primaryAgent(opts);
  if (agent === null) return empty("no agent configured");
  const read = run(opts, agent, ["issue", "get", String(ref), "--json"]);
  if (!read.ok) {
    log(`orphan liveness check for ${ref} failed: ${read.error}`, { level: "warn" });
    return empty(read.error ?? "board read failed");
  }
  const task = read.data?.task ?? {};
  const roundNum = Number(task.delivery_round);
  return {
    ok: true,
    status: typeof task.status === "string" ? task.status : null,
    heartbeat_at: typeof task.heartbeat_at === "string" && task.heartbeat_at !== "" ? task.heartbeat_at : null,
    claimed_at: typeof task.claimed_at === "string" && task.claimed_at !== "" ? task.claimed_at : null,
    status_changed_at:
      typeof task.status_changed_at === "string" && task.status_changed_at !== ""
        ? task.status_changed_at
        : null,
    delivery_round: Number.isInteger(roundNum) && roundNum > 0 ? roundNum : null,
    blocked_reason:
      typeof task.blocked_reason === "string" && task.blocked_reason !== "" ? task.blocked_reason : null,
    meta: metaMarkerOf(task.meta),
    title: typeof task.title === "string" && task.title !== "" ? task.title : null,
    error: null,
  };
}

/** Does one card still carry an open agent question? */
export function readOpenQuestionForCard(opts, ref, log = () => {}, run = runCli) {
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, open: null, error: "no agent configured" };
  const read = run(opts, agent, ["issue", "get", String(ref), "--json"]);
  if (!read.ok) {
    log(`open-question check for ${ref} failed: ${read.error}`);
    return { ok: false, open: null, error: read.error };
  }
  const task = read.data?.task ?? {};
  const comments = Array.isArray(read.data?.comments) ? read.data.comments : [];
  return { ok: true, open: questionOpen(task, newestQuestion(comments)), error: null };
}

/** Did the director actually settle an unowned card? */
export function readRouteOutcome(opts, ref, log = () => {}, run = runCli) {
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, error: "no agent configured" };
  const read = run(opts, agent, ["issue", "get", String(ref), "--json"]);
  if (!read.ok) {
    log(`route check for ${ref} failed: ${read.error}`);
    return { ok: false, error: read.error };
  }
  const task = read.data?.task ?? {};
  const assignee = task.assignee ?? {};
  const assigned =
    (typeof assignee.id === "string" && assignee.id !== "" ? assignee.id : null) ??
    (typeof assignee.display_name === "string" && assignee.display_name !== "" ? assignee.display_name : null);
  const status = typeof task.status === "string" ? task.status : null;
  return {
    ok: true,
    settled: status !== STATUS_TODO || assigned !== null,
    status,
    assigned,
    error: null,
  };
}

/** Did the director consume an accepted card's required handoff? */
export function readTriageOutcome(opts, ref, round, log = () => {}, run = runCli) {
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, error: "no agent configured" };
  const read = run(opts, agent, ["issue", "get", String(ref), "--json"]);
  if (!read.ok) {
    log(`triage check for ${ref} failed: ${read.error}`);
    return { ok: false, error: read.error };
  }
  const task = read.data?.task ?? {};
  const status = typeof task.status === "string" ? task.status : null;
  const liveRound = Number(task.delivery_round);
  if (status !== STATUS_DONE || !Number.isFinite(liveRound) || liveRound !== Number(round)) {
    return { ok: true, settled: false, stale: true, error: null };
  }
  const meta = task.meta ?? {};
  const consumed = markerMatches(meta.handoff_consumed_round, round);
  const declined = markerMatches(meta.handoff_declined_round, round);
  return { ok: true, settled: consumed || declined, stale: false, consumed, declined, error: null };
}

/** Did the director actually plan the evolution's round? */
export function readReplanOutcome(opts, input = {}, log = () => {}, run = runCli) {
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, error: "no agent configured" };
  const card = String(input.card ?? "");
  const round = Number(input.round);
  if (card === "" || !Number.isFinite(round)) return { ok: false, error: "no card or round" };
  const read = run(opts, agent, ["issue", "get", card, "--json"]);
  if (!read.ok) {
    log(`replan check for ${card} failed: ${read.error}`);
    return { ok: false, error: read.error };
  }
  const task = read.data?.task ?? {};
  const status = typeof task.status === "string" ? task.status : null;
  const liveRound = Number(task.delivery_round);
  if (Number.isFinite(liveRound) && liveRound !== round) {
    return { ok: true, settled: false, stale: true, planned: false, status, error: null };
  }
  const plan = metaMarkerOf(task.meta?.round_plan);
  if (Number(plan.round) !== round) {
    return { ok: true, settled: false, stale: false, planned: false, status, error: null };
  }
  const listed = run(opts, agent, ["issue", "list", "--parent", card, "--json", "--limit", "100"]);
  if (!listed.ok) {
    log(`replan check for ${card} could not list the increment: ${listed.error}`);
    return { ok: false, error: listed.error };
  }
  const children = Array.isArray(listed.data?.tasks) ? listed.data.tasks : [];
  if (children.length === 0) {
    return { ok: true, settled: false, stale: false, planned: true, children: 0, status, error: null };
  }
  const staleChild = children.some((child) => {
    const planRound = Number(child?.meta?.plan_round);
    return Number.isFinite(planRound) && planRound < round;
  });
  return {
    ok: true,
    settled: !staleChild,
    stale: false,
    planned: true,
    children: children.length,
    status,
    error: null,
  };
}

/** Did the director settle a checkpoint row? */
export function readCheckpointOutcome(opts, input = {}, log = () => {}, run = runCli) {
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, error: "no agent configured" };
  const card = String(input.card ?? "");
  const round = Number(input.round);
  if (card === "" || !Number.isFinite(round)) return { ok: false, error: "no card or round" };
  const read = run(opts, agent, ["issue", "get", card, "--json"]);
  if (!read.ok) {
    log(`checkpoint check for ${card} failed: ${read.error}`);
    return { ok: false, error: read.error };
  }
  const task = read.data?.task ?? {};
  const status = typeof task.status === "string" ? task.status : null;
  const liveRound = Number(task.delivery_round);
  if (Number.isFinite(liveRound) && liveRound !== round) {
    return {
      ok: true,
      settled: false,
      stale: true,
      decision: null,
      invalid: false,
      status,
      error: null,
    };
  }
  const checkpoint = metaMarkerOf(task.meta?.checkpoint);
  const decision =
    typeof checkpoint.decision === "string" && checkpoint.decision.trim() !== ""
      ? checkpoint.decision.trim()
      : null;
  const sameRound = Number(checkpoint.round) === round;
  const valid = decision !== null && EVOLUTION_CHECKPOINT_DECISIONS.includes(decision);
  const invalid = sameRound && decision !== null && !valid;
  if (invalid) {
    log(
      `checkpoint check for ${card}: unknown decision "${decision}" at round ${round} — the row does not settle`,
    );
  }
  return {
    ok: true,
    settled: sameRound && valid,
    stale: false,
    decision: sameRound && valid ? decision : null,
    invalid,
    status,
    error: null,
  };
}

/** The human/director answer that caused a same-round re-dispatch. */
export function readRedispatchContext(opts, ref, log = () => {}, run = runCli) {
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, status: null, answer: null, error: "no agent configured" };
  const read = run(opts, agent, ["issue", "get", String(ref), "--json", "--limit", "50"]);
  if (!read.ok) {
    log(`re-dispatch context for ${ref} failed: ${read.error}`);
    return { ok: false, status: null, answer: null, error: read.error };
  }
  const task = read.data?.task ?? {};
  const status = typeof task.status === "string" ? task.status : null;
  const comments = Array.isArray(read.data?.comments) ? read.data.comments : [];
  const question = newestQuestion(comments);
  let newer;
  if (question !== null) {
    const index = comments.indexOf(question);
    newer = comments
      .slice(0, index)
      .filter((comment) => isHumanComment(comment) || !isQuestionComment(comment));
  } else {
    newer = comments.filter((comment) => !isQuestionComment(comment)).slice(0, 2);
  }
  const answer = newer
    .slice()
    .reverse()
    .map((comment) => {
      const text = String(comment?.body ?? "").trim();
      return `${isHumanComment(comment) ? "[human]" : "[agent]"} ${text}`;
    })
    .filter((line) => line.trim() !== "[human]" && line.trim() !== "[agent]")
    .join("\n");
  return { ok: true, status, answer: answer.slice(0, 2000), error: null };
}

/** Did the director's turn actually settle the question? */
export function readQuestionOutcome(opts, ref, questionId, log = () => {}, run = runCli) {
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, error: "no agent configured" };
  const read = run(opts, agent, ["issue", "get", String(ref), "--json", "--limit", "50"]);
  if (!read.ok) {
    log(`question outcome for ${ref} failed: ${read.error}`);
    return { ok: false, error: read.error };
  }
  const task = read.data?.task ?? {};
  const comments = Array.isArray(read.data?.comments) ? read.data.comments : [];
  return { ok: true, ...classifyQuestionOutcome({ task, comments, questionId }) };
}

/** Did the decision lane settle one intake request? */
export function readIntakeOutcome(opts, requestId, log = () => {}, run = runCli) {
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, error: "no agent configured" };
  const read = run(opts, agent, ["intake", "get", String(requestId), "--json"]);
  if (!read.ok) {
    log(`intake outcome for ${requestId} failed: ${read.error}`);
    return { ok: false, error: read.error };
  }
  const request = read.data?.request ?? {};
  const status = typeof request.status === "string" ? request.status : null;
  return { ok: true, settled: status !== null && status !== INTAKE_STATUS.PENDING, status, error: null };
}

/** End an intake request that used up its decision turns. */
export function settleIntakeExhausted(opts, row, log = () => {}, run = runCli) {
  const requestId = trimmedText(row?.request_id);
  if (requestId === null) return { ok: false, error: "intake row has no request_id" };
  const agent = primaryAgent(opts);
  if (agent === null) return { ok: false, error: "no agent configured" };
  const listed = run(opts, agent, [
    "issue",
    "list",
    "--meta",
    `intake_request=${requestId}`,
    "--json",
    "--limit",
    String(opts.boardLimit),
  ]);
  const tasks = listed.ok && Array.isArray(listed.data?.tasks) ? listed.data.tasks : [];
  const refs = [];
  for (const task of tasks) {
    const ref = trimmedText(task?.identifier);
    if (ref !== null && !refs.includes(ref)) refs.push(ref);
  }
  const automation = { actorKind: SYSTEM_KIND };
  if (refs.length > 0) {
    const done = run(
      opts,
      BOARD_ACTOR_ID,
      ["intake", "complete", requestId, "--created", refs.join(",")],
      automation,
    );
    if (!done.ok) {
      log(`intake ${requestId}: recovery complete failed: ${done.error}`);
      return { ok: false, error: done.error };
    }
    log(`intake ${requestId}: recovered ${refs.length} card(s) the lane did not record`);
    return { ok: true, outcome: INTAKE_STATUS.CONSUMED, refs, error: null };
  }
  const failed = run(
    opts,
    BOARD_ACTOR_ID,
    ["intake", "fail", requestId, "--reason", "the decision lane did not turn the request into cards"],
    automation,
  );
  if (!failed.ok) {
    log(`intake ${requestId}: failure write failed: ${failed.error}`);
    return { ok: false, error: failed.error };
  }
  return { ok: true, outcome: INTAKE_STATUS.FAILED, refs: [], error: null };
}

/** End an intake request this host cannot route, recording why. */
export function settleIntakeUnroutable(opts, row, reason, log = () => {}, run = runCli) {
  const requestId = trimmedText(row?.request_id);
  if (requestId === null) return { ok: false, error: "intake row has no request_id" };
  const failed = run(
    opts,
    BOARD_ACTOR_ID,
    ["intake", "fail", requestId, "--reason", String(reason)],
    { actorKind: SYSTEM_KIND },
  );
  if (!failed.ok) {
    log(`intake ${requestId}: unroutable failure write refused: ${failed.error}`);
    return { ok: false, error: failed.error };
  }
  return { ok: true, outcome: INTAKE_STATUS.FAILED, error: null };
}

/**
 * Bind a `BoardPort` to one `opts` + `run` adapter (`runCli` in production,
 * in-memory fake in tests).
 *
 * @param {{opts: object, run?: typeof runCli, log?: (line: string) => void}} input
 */
export function createBoardPort({ opts, run = runCli, log = () => {} }) {
  return {
    readCardForRedispatch: (ref) => readCardForRedispatch(opts, ref, log, run),
    readCardLiveness: (ref) => readCardLiveness(opts, ref, log, run),
    readOpenQuestionForCard: (ref) => readOpenQuestionForCard(opts, ref, log, run),
    readRouteOutcome: (ref) => readRouteOutcome(opts, ref, log, run),
    readTriageOutcome: (ref, round) => readTriageOutcome(opts, ref, round, log, run),
    readReplanOutcome: (input) => readReplanOutcome(opts, input, log, run),
    readCheckpointOutcome: (input) => readCheckpointOutcome(opts, input, log, run),
    readRedispatchContext: (ref) => readRedispatchContext(opts, ref, log, run),
    readQuestionOutcome: (ref, questionId) => readQuestionOutcome(opts, ref, questionId, log, run),
    readIntakeOutcome: (requestId) => readIntakeOutcome(opts, requestId, log, run),
    settleIntakeExhausted: (row) => settleIntakeExhausted(opts, row, log, run),
    settleIntakeUnroutable: (row, reason) => settleIntakeUnroutable(opts, row, reason, log, run),
  };
}
