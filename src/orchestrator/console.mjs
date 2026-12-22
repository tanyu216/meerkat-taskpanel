#!/usr/bin/env node
/**
 * One read-only console cycle for a live `meerkat-chat` session.
 *
 * The live session is a manual operator view. This entry gives it the facts it
 * needs between ticks: who is driving the loop, and which
 * questions are actually waiting for a human. It never claims, moves, comments
 * or writes — the supervisor and the board own every write.
 *
 * The question ladder is the same one the director prompt carries:
 *   * `awaiting` cards — a human answer resumes them;
 *   * `in_progress` cards with an agent `question` that has not been **released**
 *     (a director `note` alone leaves the card open; a human answer is shown
 *     with `answered_pending_release`);
 *   * `blocked` cards whose `blocked_reason` is `decision` and whose hold
 *     question is still unanswered — the loop's rework/exhaustion holds land
 *     here, and a board comment alone does not move a blocked card;
 *   * `blocked` cards whose `blocked_reason` is `external` — operator work no
 *     agent and no board decision can move (a real host, a manual acceptance,
 *     a restart), listed whether or not a question is present;
 *   * `in_review` cards whose acceptance landing is held on a dirty project
 *     checkout or a merge conflict — the same operator work, read from the
 *     loop's landing-hold ledger rather than a board status (the card must stay
 *     `in_review`). A terminal `unlanded` record is the landing side's own
 *     bookkeeping, not a question; the patrol prunes it once its lane settles.
 * `in_review` cards are listed as pending acceptance. The card's own
 * `acceptance_mode` says who closes it — the loop for `off`/`auto`, a person
 * for `human` — so the list is a reading, not a claim about who owes the act.
 *
 * It also carries the watchdog's stall notices: `kind: "stall"` rows for the
 * reasons whose next actor is the human (`HUMAN_STALL_REASONS`). A stall is not
 * a question — there is no comment to answer; the row says the card stopped and
 * what would move it.
 *
 * Node builtins only.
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
  UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { CLI_EXIT } from "../foundation/constants.mjs";

import {
  ACCEPTANCE_MODE,
  BLOCKED_REASON,
  INTAKE_STATUS,
  TASK_KIND,
} from "../foundation/board-vocabulary.mjs";

import { installEntryCrashGuard } from "../foundation/crash-guard.mjs";
import { isEntryPoint } from "../foundation/entry-guard.mjs";
import {
  EVOLUTION_HISTORY_LIMIT,
  evolutionFactsOf,
} from "../foundation/evolution-facts.mjs";
import {
  diskInspectionHints,
  formatHostDiskSummary,
} from "../foundation/host-disk.mjs";

import { explainDispatch } from "./dispatch-explain.mjs";
import {
  activeLandingHolds,
  landingHoldText,
  readLandingHoldLedger,
} from "./landing-holds.mjs";
import { parseArgs, resolveLoopConfig } from "./options.mjs";
import {
  readOrphanRecoveryLedger,
  summarizeOrphanRecoveryLedger,
} from "./orphan-recovery.mjs";
import { answeredByHuman, newestQuestion, questionOpen } from "./questions.mjs";
import { runCli } from "./runtime.mjs";
import { probeSupervisor } from "./status.mjs";

const USAGE = `Usage: taskctl console [--json] [--agent <name>] [--actor-kind <kind>]
         [--state <path>] [--log <path>] [--config <path>]

One read-only cycle: supervisor status, questions waiting for a human, and
in_review cards pending acceptance. It never writes to the board.`;

// The chat's reminder scope (TP-0402 / TP-0859). A stall earns a queue row only
// when a person is the next actor. The loop's own recovery (`review_unapplied`),
// another card's pending work (`dependency_stall`, `blocked_dependency`,
// `blocked_defect`), a visibility-only block (`blocked_resource`), and a wait
// the console already represents by a richer row (`awaiting_question`,
// `landing_hold`, `blocked_external`) stay out — so dependency waits never
// drown out real human decisions or landing conflicts. `dispatch` surfaces
// blocked roots (including `canceled`/`in_review`/`blocked`) even when other
// cards are dispatchable.
//
// This is an allowlist on purpose: a new watchdog reason is silent until someone
// decides it warrants waking a person. `taskctl doctor` still reports every
// reason the watchdog wrote.
const HUMAN_STALL_REASONS = new Set([
  "unknown_stall",
  "blocked_clarify",
  "blocked_decision",
  "blocked_out_of_bounds",
  "blocked_worker_no_delivery",
  "blocked_unknown",
]);

async function commentsFor(opts, agent, ref) {
  const read = runCli(opts, agent, ["comment", "list", ref, "--limit", "20"]);
  return read.ok ? { comments: read.data.comments ?? [], error: null } : { comments: [], error: read.error };
}

/**
 * One evolution's facts, including its increment counts.
 *
 * The console has no board snapshot of the evolution's children, so it makes
 * the same bounded read the doctor does (`--meta evolution_of`, archived
 * included). The read is per evolution item, not per cycle: only a draft, a
 * stopped or a held evolution is ever rendered. A failed read still renders the
 * card's own facts — the history count is unknown, not zero.
 */
async function evolutionFactsFor(opts, agent, task, errors) {
  const ref = String(task?.identifier ?? "");
  let history = null;
  if (ref !== "") {
    const read = runCli(opts, agent, [
      "issue",
      "list",
      "--meta",
      `evolution_of=${ref}`,
      "--include-archived",
      "--limit",
      String(EVOLUTION_HISTORY_LIMIT),
    ]);
    if (read.ok) {
      history = Array.isArray(read.data?.tasks) ? read.data.tasks : [];
    } else {
      errors.push(`${ref} increment history: ${read.error}`);
    }
  }
  const children =
    history === null ? [] : history.filter((row) => row?.parent_id === task?.id);
  return evolutionFactsOf(task, { children, history });
}

async function tasksWithStatus(opts, agent, status) {
  const read = runCli(opts, agent, [
    "issue",
    "list",
    "--status",
    status,
    "--limit",
    String(opts.boardLimit),
  ]);
  if (!read.ok) return { tasks: [], error: read.error };
  return { tasks: Array.isArray(read.data.tasks) ? read.data.tasks : [], error: null };
}

/**
 * One cycle. Exported so the skill's tests can drive it without a process.
 *
 * @param {object} opts
 * @param {{run?: Function, isAlive?: Function, now?: Function}} [deps]
 * @param {NodeJS.ProcessEnv} [env]
 */
export async function consoleCycle(opts, deps = {}, env = process.env) {
  const agent =
    Array.isArray(opts.agents) && opts.agents.length > 0 ? opts.agents[0] : "agent";
  const now = (deps.now ?? Date.now)();
  const supervisor = probeSupervisor(opts, { ...deps, env: deps.env ?? env });
  const host = supervisor.host;
  const errors = [];
  const questions = [];

  // Why the poll has nothing to dispatch: the same read the doctor makes, so the
  // live console can answer "0 action(s)" without a second tool.
  let config = { claimUnassigned: true, recoverStale: false };
  try {
    config = resolveLoopConfig(opts, env).config;
  } catch (error) {
    errors.push(`config: ${error.message}`);
  }
  const dispatch = explainDispatch({
    opts,
    agents: Array.isArray(supervisor?.agents) ? supervisor.agents : [],
    claimUnassigned: config.claimUnassigned,
    recoverStale: config.recoverStale,
  });
  for (const message of dispatch.errors) errors.push(message);
  delete dispatch.errors;
  const ageMs = (askedAt) => {
    const at = typeof askedAt === "string" ? Date.parse(askedAt) : Number.NaN;
    return Number.isFinite(at) ? Math.max(0, now - at) : null;
  };

  const awaiting = await tasksWithStatus(opts, agent, STATUS_AWAITING);
  if (awaiting.error !== null) errors.push(`awaiting: ${awaiting.error}`);
  for (const task of awaiting.tasks) {
    const { comments, error } = await commentsFor(opts, agent, task.identifier);
    if (error !== null) errors.push(`${task.identifier} comments: ${error}`);
    const question = newestQuestion(comments);
    // A human answer in the **UI** resumes the card on the board. The next
    // `issue list` normally drops it from this set; if the snapshot is older
    // than the comment, do not ask again — the comment is already the answer.
    if (question !== null && answeredByHuman(comments, question)) continue;
    questions.push({
      ref: task.identifier,
      title: task.title ?? null,
      status: STATUS_AWAITING,
      awaiting_reason: task.awaiting_reason ?? null,
      question: question?.body ?? null,
      asked_at: question?.created_at ?? null,
      age_ms: ageMs(question?.created_at),
      answered_pending_release: false,
      kind: "awaiting",
    });
  }

  const inProgress = await tasksWithStatus(opts, agent, STATUS_IN_PROGRESS);
  if (inProgress.error !== null) errors.push(`in_progress: ${inProgress.error}`);
  for (const task of inProgress.tasks) {
    const { comments, error } = await commentsFor(opts, agent, task.identifier);
    if (error !== null) errors.push(`${task.identifier} comments: ${error}`);
    const question = newestQuestion(comments);
    // The middle rung's question is open until the card is **released** — a
    // director `note` alone is not a settle. A human answer on an in-progress
    // card is shown, but flagged: the director still owes the release.
    if (!questionOpen(task, question)) continue;
    questions.push({
      ref: task.identifier,
      title: task.title ?? null,
      status: STATUS_IN_PROGRESS,
      question: question.body ?? null,
      asked_at: question.created_at ?? null,
      age_ms: ageMs(question.created_at),
      answered_pending_release: answeredByHuman(comments, question),
      kind: "agent-question",
    });
  }

  // The loop parks a card it cannot decide (`blocked` + `blocked_reason=decision`)
  // and posts its question there. A board comment does not resume a blocked
  // card, so an answered hold is shown only through the human's own move.
  const blocked = await tasksWithStatus(opts, agent, STATUS_BLOCKED);
  if (blocked.error !== null) errors.push(`blocked: ${blocked.error}`);
  for (const task of blocked.tasks) {
    // An external block is operator work: no agent and no board decision can
    // move it, so it belongs in the human's queue even without a question.
    if (task.blocked_reason === BLOCKED_REASON.EXTERNAL) {
      const since = task.blocked_at ?? task.status_changed_at ?? null;
      questions.push({
        ref: task.identifier,
        title: task.title ?? null,
        status: STATUS_BLOCKED,
        blocked_reason: BLOCKED_REASON.EXTERNAL,
        question: null,
        asked_at: since,
        age_ms: since === null ? null : ageMs(since),
        answered_pending_release: false,
        kind: "blocked-external",
      });
      continue;
    }
    // A dependency/resource block is not the human's decision.
    if (task.blocked_reason !== BLOCKED_REASON.DECISION) continue;
    const { comments, error } = await commentsFor(opts, agent, task.identifier);
    if (error !== null) errors.push(`${task.identifier} comments: ${error}`);
    const question = newestQuestion(comments);
    if (question === null || answeredByHuman(comments, question)) continue;
    // A held evolution carries the facts the human needs to decide: the round,
    // the hold code, the last checkpoint, the digest and the increment counts.
    const evolution =
      task.kind === TASK_KIND.EVOLUTION
        ? await evolutionFactsFor(opts, agent, task, errors)
        : undefined;
    const holdCode =
      typeof task.meta?.loop_hold_code === "string" && task.meta.loop_hold_code !== ""
        ? task.meta.loop_hold_code
        : null;
    questions.push({
      ref: task.identifier,
      title: task.title ?? null,
      status: STATUS_BLOCKED,
      blocked_reason: BLOCKED_REASON.DECISION,
      ...(holdCode === null ? {} : { code: holdCode }),
      question: question.body ?? null,
      asked_at: question.created_at ?? null,
      age_ms: ageMs(question.created_at),
      answered_pending_release: false,
      kind: "blocked-decision",
      ...(evolution === undefined ? {} : { evolution }),
    });
  }

  const inReview = await tasksWithStatus(opts, agent, STATUS_IN_REVIEW);
  if (inReview.error !== null) errors.push(`in_review: ${inReview.error}`);
  // A landing hold is operator work on the project's own checkout: no agent and
  // no board decision can move it. The card stays `in_review` — the delivery is
  // waiting, not reworked — so it is listed as an external block rather than as
  // a board status. A missing ledger on a fresh install is not an error.
  //
  // An `unlanded` hold is the landing side's own bookkeeping about a card the
  // board already closed. The patrol judges it against git and drops it once
  // its lane has settled; a lane that is genuinely unmerged is the doctor's
  // branch-level `unlanded` report, not a question in the human's queue. A
  // dirty checkout or a merge conflict still is one, with the target and files.
  if (typeof opts.state === "string" && opts.state !== "") {
    const read = readLandingHoldLedger(dirname(String(opts.state)));
    if (read.error !== null) errors.push(`landing holds: ${read.error}`);
    const inReviewByRef = new Map(inReview.tasks.map((task) => [task.identifier, task]));
    for (const entry of activeLandingHolds(read.value)) {
      if (entry.kind === "unlanded") continue;
      const task = inReviewByRef.get(entry.identifier) ?? null;
      // A successful read is the filter: a superseded round is history. When the
      // read failed, the ledger is the only evidence and the hold is shown
      // rather than hidden.
      if (inReview.error === null && task === null) continue;
      const since = entry.first_at ?? entry.last_at ?? null;
      questions.push({
        ref: entry.identifier,
        title: task?.title ?? null,
        status: task?.status ?? STATUS_IN_REVIEW,
        blocked_reason: BLOCKED_REASON.EXTERNAL,
        code: entry.code ?? null,
        project_dir: entry.project_dir ?? null,
        dirty: Array.isArray(entry.dirty) ? entry.dirty : [],
        conflicts: Array.isArray(entry.conflicts) ? entry.conflicts : [],
        count: entry.count ?? null,
        question: landingHoldText(entry),
        asked_at: since,
        age_ms: since === null ? null : ageMs(since),
        answered_pending_release: false,
        kind: "blocked-external",
      });
    }
  }
  // TP-0242 — the console asks the same question the Web drawer does: a person
  // owes an acceptance only on a `human` card the board has cleared. The list
  // read used to be every `in_review` card, so `auto`/`off` deliveries (and a
  // `human` card whose review round is still open) were presented as work for
  // the human. `acceptance_ready` is the board's own close gate, so the filter
  // cannot disagree with the move.
  const pendingAcceptance = inReview.tasks
    .filter((task) => task.acceptance_mode === ACCEPTANCE_MODE.HUMAN && task.acceptance_ready === true)
    .map((task) => ({
      ref: task.identifier,
      title: task.title ?? null,
      priority: task.priority ?? null,
    }));

  // The evolution card's two un-blocked waiting states (ADR 0027 §6.3,
  // TP-0233): a `backlog` draft waits for the person's freeze, and a `todo`
  // evolution whose director checkpoint said `stop` waits for the person's
  // decision — the loop deliberately does not interrupt a person for `stop`,
  // so the console is where it becomes visible. A held evolution is a blocked
  // card above; its question carries the facts instead.
  const backlog = await tasksWithStatus(opts, agent, STATUS_BACKLOG);
  if (backlog.error !== null) errors.push(`backlog: ${backlog.error}`);
  for (const task of backlog.tasks) {
    if (task?.kind !== TASK_KIND.EVOLUTION) continue;
    const intake =
      typeof task.meta?.intake_request === "string" && task.meta.intake_request !== ""
        ? ` (intake ${task.meta.intake_request})`
        : "";
    questions.push({
      ref: task.identifier,
      title: task.title ?? null,
      status: STATUS_BACKLOG,
      question: `freeze the goal and criteria before the evolution can start${intake}`,
      asked_at: task.created_at ?? null,
      age_ms: ageMs(task.created_at),
      answered_pending_release: false,
      kind: "evolution-confirm",
      evolution: await evolutionFactsFor(opts, agent, task, errors),
    });
  }

  const todo = await tasksWithStatus(opts, agent, STATUS_TODO);
  if (todo.error !== null) errors.push(`todo: ${todo.error}`);
  for (const task of todo.tasks) {
    if (task?.kind !== TASK_KIND.EVOLUTION) continue;
    const facts = evolutionFactsOf(task);
    if (!facts.stopped) continue;
    questions.push({
      ref: task.identifier,
      title: task.title ?? null,
      status: STATUS_TODO,
      question: `the director stopped at checkpoint round ${facts.checkpoint.round}`,
      asked_at: null,
      age_ms: null,
      answered_pending_release: false,
      kind: "evolution-stopped",
      evolution: await evolutionFactsFor(opts, agent, task, errors),
    });
  }

  // TP-0392/TP-0402 — the stall watchdog's records, read from the same
  // `task.stall` projection the drawer renders. The scan runs last so every
  // richer row (an open question, a landing hold, a stopped evolution, an
  // acceptance the person owes) is already in `questions` and suppresses the
  // notice. A stalled `todo` card is the case the earlier scan missed: nobody
  // claimed it, so no question row exists for it. Only a reason whose next actor
  // is the human is a reminder; the doctor still reports the others. The card
  // trail carries the evidence.
  const listedRefs = new Set([
    ...questions.map((row) => row.ref),
    ...pendingAcceptance.map((row) => row.ref),
  ]);
  const dependencyBlockedRefs = new Set(
    (Array.isArray(dispatch.blocked) ? dispatch.blocked : []).map((row) => row.ref),
  );
  for (const task of [
    ...awaiting.tasks,
    ...inProgress.tasks,
    ...blocked.tasks,
    ...inReview.tasks,
    ...todo.tasks,
  ]) {
    const stall = task?.stall;
    if (stall === null || stall === undefined) continue;
    if (!HUMAN_STALL_REASONS.has(String(stall.reason ?? ""))) continue;
    // TP-0859: a stale `unknown_stall` on a `todo` card already proven blocked
    // by a dependency is noise — `dispatch` surfaces its roots instead.
    if (
      stall.reason === "unknown_stall" &&
      task.status === STATUS_TODO &&
      dependencyBlockedRefs.has(task.identifier)
    ) {
      continue;
    }
    if (listedRefs.has(task.identifier)) continue;
    listedRefs.add(task.identifier);
    questions.push({
      ref: task.identifier,
      title: task.title ?? null,
      status: task.status ?? null,
      blocked_reason: null,
      question: `${stall.reason}: ${stall.next_action ?? "inspect the card"}`,
      asked_at: stall.since ?? null,
      age_ms: stall.since === null || stall.since === undefined ? null : ageMs(stall.since),
      answered_pending_release: false,
      kind: "stall",
      stall,
    });
  }

  // 0007 — a submitted description the decision lane has not answered yet. It
  // has no card, so this list is the only place a human can see it; the age is
  // the fact that matters (a stuck request is invisible everywhere else).
  const pendingIntake = [];
  const intakeRead = runCli(opts, agent, [
    "intake",
    "list",
    "--status",
    INTAKE_STATUS.PENDING,
    "--limit",
    String(opts.boardLimit ?? 50),
    "--json",
  ]);
  if (!intakeRead.ok) {
    errors.push(`intake: ${intakeRead.error}`);
  } else {
    for (const request of intakeRead.data?.requests ?? []) {
      const text = String(request.text ?? "");
      pendingIntake.push({
        id: request.id,
        project: request.project_id,
        created_by: request.created_by ?? null,
        created_at: request.created_at ?? null,
        age_ms: ageMs(request.created_at),
        text: text.length > 200 ? `${text.slice(0, 200)}…` : text,
      });
    }
  }

  let orphanRecovery = summarizeOrphanRecoveryLedger(null);
  if (typeof opts.state === "string" && opts.state !== "") {
    const orphanRead = readOrphanRecoveryLedger(dirname(String(opts.state)));
    if (orphanRead.error !== null) errors.push(`orphan recoveries: ${orphanRead.error}`);
    orphanRecovery = summarizeOrphanRecoveryLedger(orphanRead.value);
  }

  return {
    ok: errors.length === 0,
    supervisor,
    host,
    questions,
    pending_acceptance: pendingAcceptance,
    pending_intake: pendingIntake,
    orphaned_children: supervisor.orphaned_children ?? null,
    leaked_processes: Number(supervisor.orphaned_children?.leaked_processes ?? 0),
    orphan_recovery: orphanRecovery,
    dispatch,
    errors,
  };
}

/** Order roots so non-waiting roots (`canceled`, `blocked`, `awaiting`, `in_review`) surface first. */
function rootDisplayPriority(status) {
  if (status === STATUS_CANCELED) return 0;
  if (status === STATUS_BLOCKED) return 1;
  if (status === STATUS_AWAITING) return 2;
  if (status === STATUS_IN_REVIEW) return 3;
  if (status === STATUS_BACKLOG) return 4;
  if (status === null || status === undefined || status === "") return 5;
  return 6;
}

function formatDispatchRoots(roots) {
  return [...roots]
    .sort(
      (left, right) =>
        rootDisplayPriority(left.status) - rootDisplayPriority(right.status) ||
        String(left.ref ?? left.id ?? "").localeCompare(String(right.ref ?? right.id ?? "")),
    )
    .map((root) => `${root.ref ?? root.id ?? "?"} ${root.status ?? UNKNOWN_VALUE}`)
    .join(", ");
}

/**
 * One line for dispatchability and open dependency roots.
 *
 * Names the candidate count and, whenever any `todo` card is held by an open
 * dependency (even when other cards are dispatchable), names the root cards
 * with their status — prioritizing non-waiting roots like `canceled`, `blocked`
 * and `in_review`.
 */
function dispatchLine(dispatch) {
  if (dispatch.checked !== true) {
    return `dispatch: not checked${dispatch.reason === null ? "" : ` (${dispatch.reason})`}`;
  }
  const inactive = Array.isArray(dispatch.inactive_projects) ? dispatch.inactive_projects : [];
  const roots = Array.isArray(dispatch.roots) ? dispatch.roots : [];
  const blocked = Array.isArray(dispatch.blocked) ? dispatch.blocked : [];
  if (dispatch.candidates > 0) {
    if (roots.length > 0) {
      return (
        `dispatch: ${dispatch.candidates} dispatchable (${dispatch.todo} todo card(s)) — ` +
        `${blocked.length} blocked by ${formatDispatchRoots(roots)}`
      );
    }
    if (inactive.length > 0) {
      const list = inactive.map((p) => `${p.id} (${p.status}, ${p.todo})`).join(", ");
      return `dispatch: ${dispatch.candidates} dispatchable (${dispatch.todo} todo card(s)) — inactive project(s): ${list}`;
    }
    return `dispatch: ${dispatch.candidates} dispatchable (${dispatch.todo} todo card(s))`;
  }
  if (roots.length === 0) {
    if (inactive.length > 0) {
      const list = inactive.map((p) => `${p.id} (${p.status}, ${p.todo})`).join(", ");
      return `dispatch: 0 dispatchable (${dispatch.todo} todo card(s)) — inactive project(s): ${list}`;
    }
    return `dispatch: 0 dispatchable (${dispatch.todo} todo card(s)) — no open dependency; the gate is elsewhere`;
  }
  return `dispatch: 0 dispatchable (${dispatch.todo} todo card(s)) — held by ${formatDispatchRoots(roots)}`;
}

/**
 * One line of evolution facts under a console question (ADR 0027 §6.3).
 *
 * The console answers "which round, why stopped, what the last evaluation
 * said" for the card a person is about to decide on; the doctor's `evolutions`
 * section is the same facts for every evolution at once.
 */
function evolutionLine(facts) {
  const parts = [`round ${facts.round}/${facts.max_rounds}`, `slice ${facts.slice_rounds}`];
  if (facts.hold !== null) {
    // The code is audit once a person's later move started a new epoch.
    parts.push(`${facts.released ? "released" : "hold"} ${facts.hold.code}`);
  }
  if (facts.checkpoint !== null) {
    parts.push(`checkpoint r${facts.checkpoint.round} ${facts.checkpoint.decision ?? "?"}`);
  }
  if (facts.digest !== null) {
    parts.push(
      `digest ${facts.digest.met} met / ${facts.digest.partial} partial / ` +
        `${facts.digest.not_met} not_met`,
    );
    if (facts.digest.must_fix.length > 0) parts.push(`must-fix ${facts.digest.must_fix.length}`);
  }
  if (facts.history !== null) {
    parts.push(`increments ${facts.increment.attached} now / ${facts.history.total} history`);
  }
  return parts.join(", ");
}

function humanReport(result) {
  const lines = [
    `supervisor: ${result.supervisor.verdict}` +
      (result.supervisor.pool?.live
        ? ` (pool pid ${result.supervisor.pool.poolPid})`
        : ""),
    ...(result.host
      ? [
          `host: ${formatHostDiskSummary(result.host)}${result.host.disk_path ? ` on ${result.host.disk_path}` : ""}`,
          ...(result.host.disk_low === true
            ? [
                "  read-only alert (no automatic host cleanup) — inspection directions:",
                ...diskInspectionHints().map((hint) => `    - ${hint}`),
              ]
            : []),
        ]
      : []),
    dispatchLine(result.dispatch),
    `questions: ${result.questions.length}`,
  ];
  for (const question of result.questions) {
    lines.push(`  ${question.ref} [${question.kind}] ${question.question ?? "(no question text)"}`);
    if (question.evolution) lines.push(`    evolution: ${evolutionLine(question.evolution)}`);
  }
  lines.push(`pending acceptance: ${result.pending_acceptance.length}`);
  for (const card of result.pending_acceptance) {
    lines.push(`  ${card.ref} ${card.title ?? ""}`);
  }
  lines.push(`pending intake: ${result.pending_intake.length}`);
  for (const request of result.pending_intake) {
    lines.push(`  ${request.id} [${request.project}] ${request.text}`);
  }
  const leakedProcesses = Number(
    result.leaked_processes ?? result.orphaned_children?.leaked_processes ?? 0,
  );
  if (
    result.supervisor?.pool?.live === true ||
    leakedProcesses > 0 ||
    (result.orphaned_children?.total ?? 0) > 0
  ) {
    lines.push(
      `leaked processes: ${leakedProcesses} ` +
        `(live children ${result.orphaned_children?.live_children ?? 0}, ` +
        `running sessions ${result.orphaned_children?.running_sessions ?? 0}` +
        ((result.orphaned_children?.total ?? 0) > 0
          ? `, orphaned ${result.orphaned_children.total}`
          : "") +
        ")",
    );
  }
  if ((result.orphan_recovery?.total_events ?? 0) > 0) {
    const rec = result.orphan_recovery;
    lines.push(
      `orphan recovery: ${rec.total_events} event(s) ` +
        `(recovered ${rec.recovered}, settled ${rec.settled}, escalated ${rec.escalated})`,
    );
    for (const ev of rec.recent.slice(0, 5)) {
      lines.push(
        `  ${ev.card ?? "?"} [${ev.action}] pid ${ev.pid ?? "?"} (${ev.recovery_count ?? 0}/${ev.max_recoveries ?? "?"}) ${ev.reason ?? ""}`.trimEnd(),
      );
    }
  }
  for (const error of result.errors) lines.push(`error: ${error}`);
  return lines.join("\n");
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @param {object} [deps]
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
    writeErr(`console: ${error.message}\n`);
    return CLI_EXIT.VALIDATION;
  }

  if (opts.help) {
    writeOut(`${USAGE}\n`);
    return 0;
  }
  const result = await consoleCycle(opts, deps, env);
  writeOut(`${json ? JSON.stringify(result, null, 2) : humanReport(result)}\n`);
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  installEntryCrashGuard("console");
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
