#!/usr/bin/env node
/**
 * The loop's deterministic passes — the one entry the tick runs.
 *
 *   taskctl patrol      notify-only SLA; never moves a card
 *   taskctl workflow    apply the board's workflow plan
 *   taskctl poll        scan → atomic claim → enqueue the handoff
 *
 * They are one file because they share one contract: parse the same flags, then
 * run one pass. The order (`patrol → workflow → poll`) belongs to the continue
 * prompt, not to this dispatcher: a review card dispatched in the workflow pass
 * must be claimable by the poll pass in the same turn.
 *
 * Each `run*Once` is exported for the tests; the process entry is `main`.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  BOARD_ACTOR_ID,
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  SYSTEM_KIND,
  UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { CLI_EXIT } from "../foundation/constants.mjs";
import {
  BLOCKED_REASON,
  COMMENT_KIND,
  LLM_MODEL_ACTOR_KINDS,
} from "../foundation/board-vocabulary.mjs";
import { checkDiskGate } from "../foundation/host-disk.mjs";
import {
  DEFAULT_DISK_PAUSE_FREE_GB,
  DEFAULT_DISK_RESUME_FREE_GB,
  DISPATCH_REJECT_REASON,
  QUESTION_LANE_ROLE,
  QUEUE_KIND,
  QUEUE_STATUS,
} from "../foundation/loop-state.mjs";
import {
  localProjectIdentities,
  readProjectMapForEdit,
  resolveWakeDir,
  resolveWakeTarget,
} from "../foundation/project-dir.mjs";
import { reviewIdentityOf } from "../foundation/review-identity.mjs";
import { formatBlockedSummary, summarizeBlockedByReason } from "../foundation/sla-patrol.mjs";
import { planStalls, STALL_NO_PROGRESS_MS } from "../foundation/stall-watch.mjs";
import { isContainer } from "../foundation/task-kind.mjs";
import { installEntryCrashGuard } from "../foundation/crash-guard.mjs";
import { isEntryPoint } from "../foundation/entry-guard.mjs";
import { candidateArgs, pruneRegistry } from "../foundation/scheduling.mjs";

import {
  collectLocalBoardRefs,
  readBoard,
  readBoardRefs,
  readHandoffTriage,
  readOpenQuestions,
  readPendingIntake,
  readUnownedTodos,
  runSlaPass,
  runWorkflowPass,
} from "./board.mjs";
import { briefCards, openCardWatch, registerCardWatch, stopCardWatch } from "./card-watch.mjs";
import { refreshOptsSnapshot } from "./config-reload.mjs";
import { holdCard as holdOnBoard, releaseCard as releaseOnBoard } from "./holds.mjs";
import { runHostDiskPatrol } from "./host-disk-patrol.mjs";
import { recoverNoDeliveryCards, tripExpiredWaitingHolds } from "./no-delivery-recovery.mjs";
import { sweepRuntimeDirs } from "./runtime-gc.mjs";
import {
  createDeferralRecorder,
  deferralGate,
  pruneDeferrals,
  readDeferralLedger,
  shouldHoldDeferral,
  writeDeferralLedger,
} from "./deferrals.mjs";
import { walkTodoDependencies } from "./dispatch-explain.mjs";
import { effectiveScanAgents, parseArgs, resolveLoopConfig, roleIsReviewer, roleIsWorker, USAGE } from "./options.mjs";
import {
  activeLandingHolds,
  pruneLandingHolds,
  readLandingHoldLedger,
  unlandedHoldSettled,
  writeLandingHoldLedger,
} from "./landing-holds.mjs";
import { announceStalls, pruneStallLedger, readStallLedger, writeStallLedger } from "./stall-notify.mjs";
import { isKindAvailable } from "./platforms.mjs";
import {
  defaultReviewerAgent,
  effectiveKindOrder,
  loadRoles,
  selectWorkerRole,
} from "../foundation/roles.mjs";
import { planPatrolClaim } from "../foundation/scheduling.mjs";
import { enqueueCard, questionDispatches, readCards } from "./queue.mjs";
import { processPendingRoutingBootstraps } from "./routing-bootstrap.mjs";
import { loadBoardRoutingConfig, routeCardsBatch } from "./semantic-router.mjs";
import {
  isReworkDispatch,
  parseWorkerKey,
  readWorkerSessions,
  sessionResetRequested,
  workerKey,
  workerRecordIsRunning,
} from "./worker-session.mjs";
import {
  createWorkspace,
  findWorkspace,
  isUsableWorkspaceRecord,
  isWorkTreeDirectory,
  listPreviousWorkspaces,
  probeRef,
  readWorkspaceRegistry,
  removeWorkspace,
  removeWorkspaceRecord,
  reusableReworkWorkspace,
  sweepLaneArtifacts,
  sweepWorkspaces,
  upsertWorkspaceRecord,
  WORKSPACE_CODES,
} from "./workspace.mjs";
import {
  buildHandoffRow,
  notifyNoResident,
  resolveRoleTarget,
  notifyReal,
  runIntakeTick,
  runPatrolTick,
  runPollTick,
  runQuestionTick,
} from "./runners.mjs";
import { syncRoleCatalog } from "./role-sync.mjs";
import { settleIntakeExhausted, settleIntakeUnroutable } from "./board-port.mjs";
import {
  acquireContinueLock,
  createLogger,
  isProcessAlive,
  loadRegistry,
  releaseContinueLock,
  runCli,
  saveRegistry,
} from "./runtime.mjs";
import { poolStatus } from "./session.mjs";

const PASS_USAGE = `Usage: taskctl <patrol|workflow|poll> [options]

  patrol     the notify-only SLA pass; no alert moves a card
  workflow   apply the board's workflow plan (issue reconcile --workflow)
  poll       scan → atomic claim → enqueue the handoff for the session pool

Options are the loop's shared flags; run \`taskctl run --help\` for the list.
`;

/**
 * The shared CLI shell: parse, `--help`, then the pass.
 *
 * @param {string} name error prefix ("patrol", "workflow", "poll")
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @param {(opts: object, env: NodeJS.ProcessEnv) => Promise<number>|number} run
 * @param {((opts: object) => string|null)|null} [validate] a refusal message, or null
 * @returns {Promise<number>} exit code
 */
async function runEntry(name, argv, env, run, validate = null) {
  let opts;
  try {
    opts = parseArgs(argv, env);
  } catch (err) {
    process.stderr.write(`${name}: ${err.message}\n`);
    return CLI_EXIT.VALIDATION;  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (validate !== null) {
    const problem = validate(opts);
    if (problem !== null) {
      process.stderr.write(`${name}: ${problem}\n`);
      return CLI_EXIT.VALIDATION;    }
  }
  return run(opts, env);
}

/**
 * Project admission for a poll claim.
 *
 * Resolves the candidate's `project` to a directory through the machine-local map
 * **before** the board is claimed, and enforces the per-project cap. A card whose
 * project is unmapped, names no directory, or has no free project slot is
 * deferred — it stays `todo`, where the next turn can offer it again.
 *
 * The brief is the gate: admission **registers the card with the hub before the
 * claim**. The hub writes the first snapshot synchronously, so a claimed card
 * still has a brief, and the registration keeps writing that file until the card
 * is `done` or `canceled` (no TTL). A registration that cannot be made, or a
 * card already terminal, defers the claim; a refused claim releases it again.
 *
 * @param {{
 *   opts: object,
 *   projectConcurrency: number,
 *   liveByDir?: Map<string, number>,
 *   queuedByDir?: Map<string, number>,
 *   watchCards?: (cards: Array<{ref: string, out: string}>) => Promise<{ok: boolean, running?: boolean, error?: string}>,
 *   stopWatch?: (target: {ref?: string|null, out?: string|null}) => Promise<unknown>,
 *   log?: (line: string) => void,
 * }} input
 * @returns {{
 *   admit: (action: object, card: object|undefined) => Promise<{ok: boolean, why?: string}>,
 *   release: (identifier: string) => Promise<unknown>,
 *   dirFor: (identifier: string) => string|null,
 * }}
 */
export function isGitCheckout(dir) {
  return existsSync(join(String(dir), ".git"));
}

/**
 * Where a card's handoff runs: its own worktree, the original's worktree (for a
 * review), or the project directory when the deployment opts out or the project
 * is not a git checkout.
 *
 * A worker in worktree mode never falls back to the shared tree: a failed
 * creation is a defer, because the whole point is that the tree is private.
 */
function prepareDispatchTarget({
  stateDir,
  workspaceMode,
  runGit,
  exists,
  mkdir,
  target,
  projectDir,
  card,
  identifier,
  log,
}) {
  // A landing-resolution card is not a review card: its identity is the meta
  // pointer at the original it resolves. It must run **in the original's lane**
  // — creating a fresh lane would resolve a conflict nobody will land. The brief
  // names the path too; this is the dispatch side of the same fact.
  const resolutionOf =
    typeof card?.meta?.landing_resolution_of === "string"
      ? card.meta.landing_resolution_of.trim()
      : "";
  if (typeof stateDir === "string" && resolutionOf !== "") {
    const round = Number(card?.meta?.landing_resolution_round ?? 1);
    const record = findWorkspace(stateDir, { identifier: resolutionOf, round });
    if (record !== null && isUsableWorkspaceRecord(record, { exists, projectDir })) {
      return { ok: true, targetDir: record.path, workspace: record, created: false };
    }
    return {
      ok: false,
      code: WORKSPACE_CODES.RESOLUTION_TARGET_MISSING,
      why:
        `${WORKSPACE_CODES.RESOLUTION_TARGET_MISSING}: the original lane ` +
        `${resolutionOf} r${round} is not a usable checkout`,
    };
  }

  if (typeof stateDir === "string" && typeof card?.review_of === "string" && card.review_of !== "") {
    const record = findWorkspace(stateDir, {
      identifier: card.review_of,
      round: card.review_round,
    });
    if (record !== null && isUsableWorkspaceRecord(record, { exists, projectDir })) {
      return { ok: true, targetDir: record.path, workspace: record, created: false };
    }
    if (record !== null) {
      // The reviewer would otherwise run in the shared checkout and could dirty
      // the tree acceptance merges into. Defer instead; the ledger escalates.
      return {
        ok: false,
        code: WORKSPACE_CODES.REVIEW_TARGET_MISSING,
        why:
          `${WORKSPACE_CODES.REVIEW_TARGET_MISSING}: the original workspace ` +
          `${record.path} is not a usable checkout`,
      };
    }
    log(`admission: review ${identifier} has no recorded workspace; running in ${projectDir}`);
    return { ok: true, targetDir: projectDir, workspace: null, created: false };
  }

  // "A lane can be created here" is the work-tree question, not the
  // "is this directory the checkout root" one: a project may be mapped to a
  // repository subdirectory (docs/projects.md allows any absolute local_path),
  // which has no `.git` of its own but is still inside the work tree.
  if (
    workspaceMode !== "worktree" ||
    !isWorkTreeDirectory(projectDir, { exists, run: runGit })
  ) {
    return { ok: true, targetDir: projectDir, workspace: null, created: false };
  }

  const round = Number(card?.delivery_round ?? 1);
  const existing = findWorkspace(stateDir, { identifier, round });
  let reuseExistingBranch = false;
  if (existing !== null) {
    if (isUsableWorkspaceRecord(existing, { exists, projectDir })) {
      return { ok: true, targetDir: existing.path, workspace: existing, created: false };
    }
    // The directory is gone or is not a checkout: drop the dead pointer and
    // re-attach the lane branch if it survived (prune + add without -b).
    log(`admission: ${identifier} r${round} workspace ${existing.path} is gone; dropping the record`);
    removeWorkspaceRecord(stateDir, { identifier, round });
    reuseExistingBranch = true;
  }

  // A rework continues in the rejected round's own tree: the uncommitted work,
  // the plan and the evidence are still there, and the agent's absolute-path
  // context stays valid. The new round gets its own record pointing at the same
  // path and branch; the previous record is kept so the reviewer and the
  // acceptance merge can still resolve their own round.
  if (isReworkDispatch(card)) {
    const previous = reusableReworkWorkspace({
      stateDir,
      identifier,
      round,
      projectDir,
      exists,
      run: runGit,
    });
    if (previous !== null) {
      const moved = { ...previous, round, created_at: previous.created_at };
      upsertWorkspaceRecord(stateDir, moved);
      log(`admission: ${identifier} r${round} reuses ${previous.path} from round ${previous.round}`);
      return { ok: true, targetDir: moved.path, workspace: moved, created: false, reused: true };
    }
  }

  // A rework continues from the most recent previous round whose branch still
  // exists — not simply the latest record, whose branch may be gone.
  let previousBranch = null;
  for (const previous of listPreviousWorkspaces(stateDir, { identifier, round })) {
    if (previous.project_dir && previous.project_dir !== projectDir) continue;
    const probe = probeRef({ projectDir, ref: previous.branch, run: runGit });
    if (probe.ok === true && probe.exists === true) {
      previousBranch = previous.branch;
      break;
    }
  }

  const created = createWorkspace({
    projectDir,
    entry: target.entry ?? null,
    project: target.project ?? card?.project ?? null,
    identifier,
    round,
    title: card?.title ?? null,
    previousBranch,
    reuseExistingBranch,
    run: runGit,
    exists,
    mkdir,
    log,
  });
  if (created.ok !== true) {
    return { ok: false, why: `${created.code}: ${created.message}`, code: created.code };
  }
  upsertWorkspaceRecord(stateDir, created.workspace);
  return { ok: true, targetDir: created.workspace.path, workspace: created.workspace, created: true };
}

/** Undo a workspace this pass created but will not use. */
function discardWorkspace({ stateDir, workspace, runGit }) {
  if (workspace === null || workspace === undefined) return;
  const result = removeWorkspace({ workspace, run: runGit });
  if (result.worktreeRemoved) {
    removeWorkspaceRecord(stateDir, {
      identifier: workspace.identifier,
      round: workspace.round,
    });
  }
}

/**
 * The deferral recorder both admission sites share: the poll pass and the
 * patrol's LLM turn. The board write is the escalation itself — one note per
 * (streak, failure code), attributed to `Board`.
 */
function deferralRecorderFor(opts, stateDir, log) {
  return createDeferralRecorder({
    stateDir,
    dryRun: opts.dryRun === true,
    log,
    notify: opts.dryRun === true ? () => {} : notifyReal(opts, log),
    postComment: (ref, body) => {
      const posted = runCli(
        opts,
        BOARD_ACTOR_ID,
        ["comment", "add", ref, "--kind", COMMENT_KIND.NOTE, "--file", "-"],
        { actorKind: SYSTEM_KIND, input: body },
      );
      return posted.ok ? { ok: true } : { ok: false, error: posted.error };
    },
  });
}

/**
 * Record one patrol **admission** failure and park the card at its bound.
 *
 * The patrol is the second admission site: it must count the same card-scoped
 * failure the poll counts, or the lane retries silently forever. The hold bound
 * and the ledger are the shared ones; only the board write differs (patrol is
 * pre-claim here, so nothing is handed back).
 *
 * Exported with injected side effects so the bound is testable without a hub
 * or a resident pool — the closure that calls it cannot be reached otherwise.
 *
 * @param {{deferrals: object, hold: Function, log?: Function}} input
 * @param {{identifier: string, code?: string, reason: string, round: number,
 *   version?: number|null, blockedReason?: string}} failure
 * @returns {Promise<{held: boolean, entry: object|null}>}
 */
export async function recordPatrolAdmissionFailure(input, failure) {
  const {
    identifier,
    code = DISPATCH_REJECT_REASON.ADMISSION_FAILED,
    reason,
    round,
    version = null,
    blockedReason = BLOCKED_REASON.EXTERNAL,
  } = failure;
  const { deferrals, hold, log = () => {} } = input;
  const entry = deferrals.record(identifier, { code, reason, round, version });
  if (!shouldHoldDeferral(entry)) return { held: false, entry };
  const held = await hold(identifier, {
    code: entry.code ?? code,
    reason: entry.reason ?? reason,
    blockedReason,
  });
  if (held?.ok === true) {
    deferrals.clear(identifier);
    log(
      `patrol: ${identifier} parked after ${entry.count} consecutive ${entry.code ?? code} failures`,
      { level: "warn" },
    );
    return { held: true, entry };
  }
  log(`patrol: hold ${identifier} failed (${held?.error ?? "unknown error"})`, { level: "error" });
  return { held: false, entry };
}

/**
 * Settle a patrol turn whose **claim succeeded** but whose dispatch cannot
 * start: hand the claim back, or park the card at the dispatch bound.
 *
 * A card left `in_progress` with no process is a silent lock; this is the one
 * place that ends it. The claim itself bumps the board version, so the streak
 * is recorded version-less — a version-keyed entry would reset on every pass
 * and never reach the bound. The watch and any workspace this pass created are
 * released either way.
 *
 * @param {{stateDir: string, log: Function, deferrals: object, hold: Function,
 *   release: Function, stopWatch?: Function, discard?: Function}} input
 * @param {{identifier: string, reason: string, round: number,
 *   owned?: object|null, workspace?: object|null, workspaceCreated?: boolean}} failure
 * @returns {Promise<{ok: false}>}
 */
export async function settlePatrolDispatchFailure(input, failure) {
  const {
    identifier,
    reason,
    round,
    owned = null,
    workspace = null,
    workspaceCreated = false,
  } = failure;
  const { log, deferrals, hold, release, stopWatch = async () => {}, discard = () => {} } = input;
  const entry = deferrals.record(identifier, {
    code: DISPATCH_REJECT_REASON.DISPATCH_FAILED,
    reason,
    round,
    version: null,
  });
  if (shouldHoldDeferral(entry)) {
    const held = await hold(identifier, {
      code: DISPATCH_REJECT_REASON.DISPATCH_FAILED,
      reason,
      blockedReason: BLOCKED_REASON.RESOURCE,
    });
    if (held?.ok === true) deferrals.clear(identifier);
    else log(`patrol: could not park ${identifier} (${held?.error ?? "unknown error"})`, { level: "error" });
  } else {
    const released = await release(identifier, { reason });
    if (released?.ok !== true) {
      // The claim is still held: fall through to the hard stop rather than
      // leaving an in_progress card with no owner.
      const held = await hold(identifier, {
        code: DISPATCH_REJECT_REASON.CLAIM_RELEASE_FAILED,
        reason,
        blockedReason: BLOCKED_REASON.RESOURCE,
      });
      if (held?.ok !== true) {
        log(`patrol: release and hold both failed for ${identifier}`, { level: "error" });
      }
    }
  }
  if (owned !== null) await stopWatch(owned);
  if (workspaceCreated === true) discard(workspace);
  return { ok: false };
}

export function createProjectAdmission(input) {
  const { opts, projectConcurrency, stateDir } = input;
  // A caller that supplies project maps counts by project; the older direct
  // callers still pass directory maps and keep the directory cap.
  const byProject = input.liveByProject !== undefined || input.queuedByProject !== undefined;
  const liveBy = byProject ? (input.liveByProject ?? new Map()) : (input.liveByDir ?? new Map());
  const queuedBy = byProject ? (input.queuedByProject ?? new Map()) : (input.queuedByDir ?? new Map());
  const workspaceMode = input.workspaceMode ?? "shared";
  const runGit = input.runGit;
  const exists = input.exists;
  const mkdir = input.mkdir;
  const watchCards = input.watchCards ?? ((cards) => registerCardWatch(opts, cards));
  const stopWatch = input.stopWatch ?? ((target) => stopCardWatch(opts, target));
  const log = input.log ?? (() => {});
  const admitted = new Map();
  const registrations = new Map();
  const claimedBy = new Map();
  const warnedCheckouts = new Set();
  const capacityKey = (project, dir) => (byProject ? project : dir);

  return {
    async admit(action, card) {
      const project = typeof card?.project === "string" ? card.project.trim() : "";
      if (project === "") {
        return {
          ok: false,
          why: "the card names no project",
          code: DISPATCH_REJECT_REASON.ADMISSION_NO_PROJECT,
          accounted: true,
        };
      }
      const target = resolveWakeTarget({ project, projectsJson: opts.projectsJson });
      if (target.ok !== true) {
        const first = String(target.message ?? "").split("\n")[0];
        // The fold names the ledger code here, at the branch that refuses; the
        // underlying `PROJECT_DIR_*` cause survives in the prose.
        return {
          ok: false,
          why: `${target.code}: ${first}`,
          code: DISPATCH_REJECT_REASON.ADMISSION_PROJECT_DIR,
          accounted: true,
        };
      }
      const projectDir = target.dir;
      const key = capacityKey(project, projectDir);
      const used = (liveBy.get(key) ?? 0) + (queuedBy.get(key) ?? 0) + (claimedBy.get(key) ?? 0);
      if (used >= projectConcurrency) {
        return {
          ok: false,
          why: `project ${project} is at its concurrency cap`,
          code: DISPATCH_REJECT_REASON.ADMISSION_CONCURRENCY_CAP,
          accounted: false,
        };
      }

      const identifier =
        typeof card?.identifier === "string" && card.identifier !== ""
          ? card.identifier
          : action.identifier;

      const prepared = prepareDispatchTarget({
        stateDir,
        workspaceMode,
        runGit,
        exists,
        mkdir,
        target,
        projectDir,
        project,
        card,
        identifier,
        log,
      });
      if (prepared.ok !== true) {
        // Same fold: one ledger code for "the lane's workspace is unusable",
        // the `WORKSPACE_*` cause kept in the prose.
        return {
          ok: false,
          why: prepared.why,
          code: DISPATCH_REJECT_REASON.ADMISSION_WORKSPACE,
          accounted: true,
        };
      }
      const targetDir = prepared.targetDir;

      // Shared-tree mode is explicit now; keep the warning for a deployment
      // that has not switched to worktrees yet.
      if (
        prepared.workspace === null &&
        projectConcurrency > 1 &&
        isWorkTreeDirectory(projectDir, { exists, run: runGit }) &&
        !warnedCheckouts.has(projectDir)
      ) {
        warnedCheckouts.add(projectDir);
        log(
          `admission: ${projectDir} is a shared git checkout; workers run in parallel — ` +
            "set --workspace=worktree to isolate them",
        );
      }

      // One registration covers the card and, for a review, its original; each
      // gets its own exact file in the same target directory. The hub writes
      // the first snapshot before this returns.
      const cards = opts.dryRun === true ? null : briefCards(targetDir, identifier, card?.review_of);
      if (cards !== null) {
        const watched = await watchCards(cards);
        if (watched?.ok !== true) {
          if (prepared.created) discardWorkspace({ stateDir, workspace: prepared.workspace, runGit });
          return {
            ok: false,
            why: `card brief watch failed: ${watched?.error ?? "unknown error"}`,
            code: DISPATCH_REJECT_REASON.ADMISSION_BRIEF_WATCH_FAILED,
            accounted: true,
          };
        }
        if (watched.running === false) {
          // The hub wrote the final brief and opened no stream. Claiming would
          // leave a worker with nothing to keep fresh; the card is terminal.
          if (prepared.created) discardWorkspace({ stateDir, workspace: prepared.workspace, runGit });
          return {
            ok: false,
            why: `card is already terminal (${watched.reason ?? "terminal"})`,
            code: DISPATCH_REJECT_REASON.ADMISSION_CARD_TERMINAL,
            accounted: false,
          };
        }
        // Only a registration this pass created may be released. A covered or
        // reused registration belongs to another owner; releasing it would
        // retire a brief someone else still depends on. Address the stop by a
        // card this registration actually holds, never by a covered one.
        if (watched.owned === true) {
          const registered = Array.isArray(watched.cards)
            ? watched.cards.find(
                (entry) => typeof entry?.ref === "string" && typeof entry?.path === "string",
              )
            : undefined;
          if (registered !== undefined) {
            registrations.set(action.identifier, { ref: registered.ref, out: registered.path });
          }
        }
      }

      admitted.set(action.identifier, {
        targetDir,
        projectDir,
        project,
        workspace: prepared.workspace,
        created: prepared.created,
      });
      claimedBy.set(key, (claimedBy.get(key) ?? 0) + 1);
      return { ok: true };
    },
    async release(identifier) {
      const registered = registrations.get(identifier);
      registrations.delete(identifier);
      const entry = admitted.get(identifier);
      admitted.delete(identifier);
      // Admission reserves the project slot before the claim; a refused claim
      // must give it back, or one conflict would shrink the pass's capacity.
      // A workspace this pass created is cleaned up too: nothing will run in it.
      if (entry !== undefined) {
        const key = capacityKey(entry.project, entry.projectDir);
        claimedBy.set(key, Math.max(0, (claimedBy.get(key) ?? 1) - 1));
        if (entry.created) {
          discardWorkspace({ stateDir, workspace: entry.workspace, runGit });
        }
      }
      // No owned registration (reused/covered, or none was made): nothing to
      // stop — the watch belongs to another owner.
      if (registered === undefined) return { ok: true, stopped: false };
      return stopWatch({ ref: registered.ref, out: registered.out });
    },
    dirFor(identifier) {
      return admitted.get(identifier)?.targetDir ?? null;
    },
    contextFor(identifier) {
      return admitted.get(identifier) ?? null;
    },
  };
}

/**
 * The resident dispatch: write one claimed card's handoff into the card queue.
 * The pool manager takes it from there; this process never starts an agent.
 *
 * @param {{
 *   opts: object,
 *   config: object,
 *   stateDir: string,
 *   admission: {dirFor: (id: string) => string|null},
 *   log?: (line: string) => void,
 * }} input
 * @returns {(action: object, card: object|undefined) => Promise<{ok: boolean, pid?: null, queued?: boolean, dryRun?: boolean, error?: string}>}
 */
export function createQueueDispatch(input) {
  const { opts, config, stateDir, admission } = input;
  const log = input.log ?? (() => {});
  const loggedRoleWarnings = new Set();
  return async (action, card) => {
    if (opts.dryRun) return { ok: true, pid: null, dryRun: true };
    const context =
      typeof admission.contextFor === "function" ? admission.contextFor(action.identifier) : null;
    const dir = context?.targetDir ?? admission.dirFor(action.identifier);
    if (dir === null || dir === undefined) {
      return {
        ok: false,
        code: DISPATCH_REJECT_REASON.ADMISSION_FAILED,
        error: "no admitted project directory",
      };
    }
    // Roles and the decision policy resolve from the project checkout, not the
    // worktree: `.meerkat/roles/` lives at the project root.
    const projectDir = context?.projectDir ?? dir;
    const round = card?.delivery_round ?? card?.review_round ?? 1;
    const handoffRow = buildHandoffRow({ opts, config, action, card, projectDir, round, resident: true });
    const { role, agentRole, actorKind, platformFallback, roleWarnings, handoff, worker_key, executorReady } = handoffRow;
    if (!executorReady) {
      return {
        ok: false,
        code:
          handoffRow.assignmentMismatch !== null && handoffRow.assignmentMismatch !== undefined
            ? DISPATCH_REJECT_REASON.ASSIGNMENT_MISMATCH
            : DISPATCH_REJECT_REASON.REVIEWER_ROLE_MISSING,
        error:
          handoffRow.assignmentMismatch ??
          `review card assignee ${action.agent} is not an installed reviewer-lane role; not dispatching ${action.identifier}`,
      };
    }
    for (const warning of roleWarnings) {
      if (loggedRoleWarnings.has(warning)) continue;
      loggedRoleWarnings.add(warning);
      log(`roles: ${warning}`);
    }
    if (platformFallback !== null) {
      const key = `${agentRole ?? action.agent}->${platformFallback}`;
      if (!loggedRoleWarnings.has(key)) {
        loggedRoleWarnings.add(key);
        log(`roles: ${agentRole ?? action.agent} runs on ${platformFallback} (its preferred kind is unavailable)`);
      }
    }
    if (actorKind === null) {
      const who = handoffRow.agent_role ?? action.agent;
      return {
        ok: false,
        code: DISPATCH_REJECT_REASON.ROLE_NO_PLATFORM,
        error: `no available platform carries role ${who}; not dispatching ${action.identifier}`,
      };
    }
    // A rework reuses the previous round's tree and conversation; a one-shot
    // `meta.session_reset=yes` keeps the tree but forces a fresh conversation.
    const rework = isReworkDispatch(card);
    const forceFresh = sessionResetRequested(card);
    const queued = enqueueCard(stateDir, {
      card: action.identifier,
      role,
      agent: action.agent,
      agent_role: agentRole,
      actor_kind: actorKind,
      requested_model: handoffRow.requested_model ?? null,
      routing_rule_id: handoffRow.routing_rule_id ?? null,
      routing_reason: handoffRow.routing_reason ?? null,
      project: card?.project ?? null,
      project_dir: projectDir,
      target_dir: dir,
      workspace: context?.workspace ?? null,
      round,
      worker_key,
      rework,
      carry_from_round: rework ? Math.max(1, Number(card?.delivery_round ?? round) - 1) : null,
      force_fresh: forceFresh,
      handoff,
      // The subscriber maps an event's `task_id` (UUID) back to the card; the
      // identifier alone is not in the event. A review row also keeps its
      // original's brief fresh.
      task_id: card?.id ?? null,
      review_of: card?.review_of ?? null,
      review_round: card?.review_round ?? null,
    });
    if (!queued.ok) return { ok: false, error: queued.error };

    // The reset is one-shot. A row that ran into a *processing* turn did not
    // take the flag, so the marker stays for the next round; a queued (new or
    // merged) row consumed it and the marker is cleared to `no`. A failed clear
    // is only a warning: the next round simply resets once more, never silently
    // ignoring the request.
    if (forceFresh && queued.superseded !== true) {
      const cleared = runCli(
        opts,
        BOARD_ACTOR_ID,
        ["issue", "meta", action.identifier, "--meta", "session_reset=no"],
        { actorKind: SYSTEM_KIND },
      );
      if (!cleared.ok) {
        log(`session_reset: could not clear ${action.identifier}: ${cleared.error}`, { level: "warn" });
      }
    }

    // No post-claim export: the claim itself is an event, and the registration
    // made before it refreshes the brief. One writer, one path.
    return { ok: true, pid: null, queued: !queued.coalesced };
  };
}

/**
 * The explicit Worker fallback's two board writes (ADR 0015): re-route the card,
 * then leave the `change` comment that says why. Both are the **orchestrator's**
 * writes — the loop decided the re-route, not the first scanner — and the
 * assignment carries the version the scan saw, so a concurrent edit refuses it
 * instead of reverting a human's change.
 *
 * @param {object} opts
 * @param {(line: string, meta?: object) => void} log
 * @param {string} identifier
 * @param {string} agent the Worker role's agent name
 * @param {{reason?: string, ifVersion?: number}} [options]
 * @returns {{ok: boolean, version?: number, dryRun?: boolean, error?: string}}
 */
export function reassignCard(opts, log, identifier, agent, options = {}) {
  if (opts?.dryRun) return { ok: true, dryRun: true };
  const args = ["issue", "assign", identifier, "--assignee", agent];
  if (options.ifVersion !== undefined) args.push("--if-version", String(options.ifVersion));
  const assigned = runCli(opts, BOARD_ACTOR_ID, args, { actorKind: SYSTEM_KIND });
  if (!assigned.ok) {
    return { ok: false, error: assigned.error, ...(assigned.code ? { code: assigned.code } : {}) };
  }
  const version = assigned.data?.task?.version;
  const commented = runCli(
    opts,
    BOARD_ACTOR_ID,
    ["comment", "add", identifier, "--kind", COMMENT_KIND.CHANGE, "--file", "-"],
    { actorKind: SYSTEM_KIND, input: String(options.reason ?? "") },
  );
  if (!commented.ok) {
    // The route is already the board's; the claim can still be correct. The
    // missing audit line is an error in the log, not a reason to strand a card
    // that is now routable.
    log(`reassign ${identifier}: change comment failed: ${commented.error}`, { level: "error" });
  }
  return { ok: true, version };
}

/**
 * True iff `card` already carries the full wire fields (`kind`, `description`,
 * `labels`, frozen `acceptance`) required by Gate 3 (`match_kinds`,
 * `match_labels`) and Gate 5 (ADR 0055 §3.2 Card Digest). `issue candidates`
 * (`candidateOf`) and `issue list` (`view: "summary"`) omit some or all of
 * these fields.
 */
function cardHydratedForRouting(card) {
  return (
    card !== null &&
    typeof card === "object" &&
    typeof card.kind === "string" &&
    card.kind !== "" &&
    Object.prototype.hasOwnProperty.call(card, "description") &&
    Array.isArray(card.labels) &&
    Array.isArray(card.acceptance)
  );
}

/**
 * Hydrate an admitted card via `taskctl issue get <identifier>` before routing
 * when enabled rules exist, so Gate 3 `match_kinds` / `match_labels` and
 * Gate 5 Card Digest see real board wire fields (`kind`, `description`,
 * `labels`, `acceptance`).
 * Fail-soft: returns the original `card` if `issue get` fails or returns no task.
 */
function hydrateCardForRouting(opts, card, identifier, log = () => {}) {
  if (cardHydratedForRouting(card)) return card;
  const ref = String(identifier ?? card?.identifier ?? "").trim();
  if (ref === "") return card ?? { identifier: ref };
  const read = runCli(opts, BOARD_ACTOR_ID, ["issue", "get", ref], { actorKind: SYSTEM_KIND });
  const task =
    read.ok === true && read.data?.task !== null && typeof read.data?.task === "object"
      ? read.data.task
      : null;
  if (task === null) {
    if (read.ok !== true) {
      log(
        `llm routing: issue get ${ref} failed (${read.error ?? UNKNOWN_VALUE}) — routing with partial card`,
        { level: "warn" },
      );
    }
    return card ?? { identifier: ref };
  }
  const assigneeKind =
    (typeof task.assignee?.kind === "string" && task.assignee.kind.trim() !== ""
      ? task.assignee.kind.trim()
      : null) ??
    (typeof task.assignee_kind === "string" && task.assignee_kind.trim() !== ""
      ? task.assignee_kind.trim()
      : null) ??
    (typeof card?.assignee_kind === "string" && card.assignee_kind.trim() !== ""
      ? card.assignee_kind.trim()
      : null);
  return {
    ...(card ?? {}),
    ...task,
    project: card?.project ?? task.project_id ?? task.project ?? null,
    assignee:
      typeof card?.assignee === "string"
        ? card.assignee
        : (task.assignee?.display_name ?? null),
    assignee_kind: assigneeKind,
  };
}

/**
 * Resolve a same-round locked routing decision from `sessions.state.json`
 * (ADR 0055 §4.2), shared by both `runPollOnce` and `runPatrolOnce`.
 *
 * Locks `(actorKind, requestedModel, routingRuleId, routingReason)` only when:
 *   1. `meta.session_reset=yes` is not set on the card;
 *   2. a non-blocked stored record exists for `workerKey(identifier, round)`;
 *   3. `stored.agent` matches the current dispatch `agent` (case-insensitively)
 *      so a reassigned card never inherits another role's lock;
 *   4. `stored.actorKind` is installed for `role`, currently available on this
 *      host, and does not conflict with a concrete `card.assignee_kind`.
 */
export function resolveSameRoundLock({
  workers,
  identifier,
  card,
  round,
  role,
  agent,
  kindAvailable,
}) {
  if (sessionResetRequested(card)) return null;
  const stored = workers?.[workerKey(identifier, round)];
  if (stored === undefined || stored === null || stored.blocked === true) return null;
  const pinnedKind =
    typeof stored.actorKind === "string" && stored.actorKind.trim() !== ""
      ? stored.actorKind.trim()
      : null;
  if (pinnedKind === null) return null;
  const storedAgent = typeof stored.agent === "string" ? stored.agent.trim() : "";
  const currentAgent = typeof agent === "string" ? agent.trim() : "";
  if (
    currentAgent !== "" &&
    (storedAgent === "" || storedAgent.toLowerCase() !== currentAgent.toLowerCase())
  ) {
    return null;
  }
  const rawAssigneeKind =
    typeof card?.assignee_kind === "string" && card.assignee_kind.trim() !== ""
      ? card.assignee_kind.trim()
      : typeof card?.assignee?.kind === "string" && card.assignee.kind.trim() !== ""
        ? card.assignee.kind.trim()
        : "";
  if (LLM_MODEL_ACTOR_KINDS.includes(rawAssigneeKind) && rawAssigneeKind !== pinnedKind) {
    return null;
  }
  const installed =
    role === null ||
    (Array.isArray(role.installedOn) && role.installedOn.includes(pinnedKind)) ||
    role.platform === pinnedKind;
  if (!installed || (typeof kindAvailable === "function" && !kindAvailable(pinnedKind))) {
    return null;
  }
  return {
    actorKind: pinnedKind,
    requestedModel:
      typeof stored.requestedModel === "string" && stored.requestedModel.trim() !== ""
        ? stored.requestedModel.trim()
        : null,
    routingRuleId:
      typeof stored.routingRuleId === "string" && stored.routingRuleId.trim() !== ""
        ? stored.routingRuleId.trim()
        : null,
    routingReason:
      typeof stored.routingReason === "string" && stored.routingReason.trim() !== ""
        ? stored.routingReason.trim()
        : null,
    lockedSameRound: true,
  };
}

/**
 * The patrol's claim step (ADR 0015): claim as the **planned identity**, and
 * when the plan carries a Worker fallback, formally re-route the card first.
 *
 * The order is the poll's: the board decides the claim from the route, so the
 * route must name the executor before the claim. Both writes carry the version
 * the scan saw — the assignment directly, the claim from the assignment's
 * returned version — so a concurrent edit defers instead of reverting it. The
 * caller owns workspace and brief-watch cleanup on failure.
 *
 * @param {object} opts
 * @param {(line: string, meta?: object) => void} log
 * @param {string} identifier
 * @param {{kind: "claim", agent: string, reassign?: {from: string, to: string, reason: string}}} plan
 * @param {{ifVersion?: number}} [options] the scanned version guard for a reassignment
 * @returns {{ok: boolean, phase?: "reassign"|"claim", error?: string}}
 */
export function claimPatrolCard(opts, log, identifier, plan, options = {}) {
  let claimVersion;
  if (plan.reassign !== undefined) {
    const moved = reassignCard(opts, log, identifier, plan.reassign.to, {
      reason: plan.reassign.reason,
      ifVersion: options.ifVersion,
    });
    if (moved.ok !== true) return { ok: false, phase: "reassign", error: moved.error };
    claimVersion = moved.version;
  }
  const args = ["issue", "claim", identifier];
  if (claimVersion !== undefined) args.push("--if-version", String(claimVersion));
  const claimKind =
    typeof options.actorKind === "string" && options.actorKind !== ""
      ? options.actorKind
      : typeof plan?.actorKind === "string" && plan.actorKind !== ""
        ? plan.actorKind
        : opts.actorKind;
  const claimed = runCli(opts, plan.agent, args, { actorKind: claimKind });
  return claimed.ok ? { ok: true } : { ok: false, phase: "claim", error: claimed.error };
}

/**
 * One poll pass: scan, atomically claim, enqueue the handoff.
 *
 * **Poll never spawns.** It claims on the board and writes the handoff to the
 * card queue; the card's own resident session (one per card, worker or review)
 * takes the handoff in that card's directory. Without a live pool there is
 * nowhere to send the handoff, so this pass claims **nothing** and alerts once —
 * a claimed card that cannot run is worse than an untouched one.
 *
 * An empty board scans nothing; a refused claim never enqueues. `--recover-stale`
 * also offers stale `in_progress` claims.
 *
 * @param {object} opts
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>} exit code
 */
export async function runPollOnce(rawOpts, env = process.env) {
  const opts = refreshOptsSnapshot(rawOpts, env);
  const log = createLogger(opts, env);
  const { config } = resolveLoopConfig(opts, env);
  const stateDir = dirname(String(opts.state));
  const deferrals = deferralRecorderFor(opts, stateDir, log);
  // A card whose admission has failed a pattern of times is not re-offered on
  // every pass: the backoff is the counter's whole purpose.
  const deferralNow = Date.now();
  const deferralCards = readDeferralLedger(stateDir).value.cards;

  // Discovery is the routing: the scan set is every discovered worker-lane role,
  // plus the configured reviewers. A role installed on this kind sees its cards
  // without being listed anywhere; a writer identity with no role skill can
  // write but is never claimable.
  const roleSet = opts.roles ?? loadRoles({
    home: typeof opts.home === "string" ? opts.home : null,
    primaryKind: opts.actorKind,
    kindOrder: opts.kindOrder,
    explicitDir: opts.rolesDir ?? null,
  });
  const agents = effectiveScanAgents({ roleSet });
  // Publish the discovered set locally through `taskctl` — before the no-pool
  // return, so every poll (resident or not) keeps the catalog fresh. A failure is
  // logged and never blocks a claim: routing does not read this file.
  syncRoleCatalog({ opts, roleSet, log });
  // Dispatch honesty: a role whose carrying CLIs cannot start is not claimed.
  // The supervisor already sets this probe; a bare poll gets the same PATH probe.
  const kindAvailable = opts.kindAvailable ?? ((kind) => isKindAvailable(kind, { env }));

  const pool = poolStatus({ opts, isAlive: isProcessAlive });
  if (!pool.live) {
    log(`poll: skipped — no resident session pool (${pool.reason ?? UNKNOWN_VALUE}); 0 cards claimed`);
    if (!opts.dryRun) notifyNoResident(opts, log, pool);
    return 0;
  }

  // TP-0828 — host disk low-water hysteresis backpressure: pause claiming and
  // dispatching new cards below `diskPauseFreeGb`, stay paused through
  // `[diskPauseFreeGb, diskResumeFreeGb)`, and resume automatically once free
  // space reaches `diskResumeFreeGb`.
  const diskPauseFreeGb = Number(opts.diskPauseFreeGb ?? DEFAULT_DISK_PAUSE_FREE_GB);
  const rawDiskResumeFreeGb = Number(opts.diskResumeFreeGb ?? DEFAULT_DISK_RESUME_FREE_GB);
  const diskResumeFreeGb =
    diskPauseFreeGb > 0 ? Math.max(diskPauseFreeGb, rawDiskResumeFreeGb) : rawDiskResumeFreeGb;
  const diskGate = checkDiskGate({
    stateDir,
    pauseFreeGb: diskPauseFreeGb,
    resumeFreeGb: diskResumeFreeGb,
    freeGb: opts.diskFreeGb,
    readFreeGb: opts.readDiskFreeGb,
    enospcOpen: pool.enospcCircuit?.open === true,
    persist: !opts.dryRun,
  });
  const freeGbText = diskGate.freeGb === null ? UNKNOWN_VALUE : `${diskGate.freeGb}GB`;
  if (diskGate.transition === "resumed") {
    log(
      `poll: disk gate resumed (free ${freeGbText} >= ${diskGate.resumeFreeGb}GB) — dispatching again`,
      {
        level: "info",
        event: "disk_gate_resumed",
        freeGb: diskGate.freeGb,
        pauseFreeGb: diskGate.pauseFreeGb,
        resumeFreeGb: diskGate.resumeFreeGb,
      },
    );
  }
  if (diskGate.paused) {
    if (diskGate.transition === "paused") {
      log(
        `poll: disk gate paused (free ${freeGbText} < ${diskGate.pauseFreeGb}GB, resume >= ${diskGate.resumeFreeGb}GB) — skipping new card dispatch`,
        {
          level: "warn",
          event: "disk_gate_paused",
          freeGb: diskGate.freeGb,
          pauseFreeGb: diskGate.pauseFreeGb,
          resumeFreeGb: diskGate.resumeFreeGb,
        },
      );
    } else {
      log(
        `poll: disk gate held (free ${freeGbText}, resume >= ${diskGate.resumeFreeGb}GB) — skipping new card dispatch`,
        {
          level: "debug",
          event: "disk_gate_held",
          freeGb: diskGate.freeGb,
          pauseFreeGb: diskGate.pauseFreeGb,
          resumeFreeGb: diskGate.resumeFreeGb,
        },
      );
    }
    return 0;
  }

  // A card parked on an unanswered question is a **dormant claim**, like
  // `awaiting`: no stale re-claim may put a second worker on it before the
  // director answers. The refs are read regardless of whether this pool can
  // enqueue question rows: an older pool still must not re-claim a parked card.
  const openQuestionRefs = new Set();
  // A dry run makes no claims, so it needs no filter and must not turn a read
  // failure into a different candidate list.
  let questionsKnown = opts.dryRun === true;

  // The question lane rides poll: a worker's unanswered question is handed to
  // the director lane before the subagent budget is consulted (a question is
  // not a subagent). The capability guard keeps an older pool from receiving
  // rows it would treat as handoffs.
  if (!opts.dryRun) {
    const open = readOpenQuestions(opts, log);
    if (open.ok) {
      questionsKnown = true;
      for (const row of open.rows) openQuestionRefs.add(String(row.ref));
      if ((pool.capabilities ?? []).includes("question-lane")) {
        const result = runQuestionTick({
          questions: open.rows,
          resolveDir: (project) => resolveWakeDir({ project, projectsJson: opts.projectsJson }),
          enqueue: (row) => enqueueCard(stateDir, row),
          dispatches: (questionId) => questionDispatches(stateDir, questionId),
          log,
        });
        if (result.enqueued > 0) {
          log(`questions: ${result.enqueued} open question(s) enqueued for the director`);
        }
      }
    } else {
      log(`questions: the open-question read failed (${open.error}) — stale in-progress claims are not offered this pass`);
    }
  }

  // The director's routing fallback: a `todo` card still unassigned past the
  // window. A dedicated reviewer never takes it; the row is a decision row, not
  // a handoff, so it consumes no worker slot.
  if (!opts.dryRun && (pool.capabilities ?? []).includes("question-lane")) {
    const routes = readUnownedTodos(opts, log);
    if (routes.ok && routes.rows.length > 0) {
      let routed = 0;
      for (const row of routes.rows) {
        const rowId = `route:${row.ref}`;
        if (questionDispatches(stateDir, rowId) >= 2) continue;
        const resolved = resolveWakeDir({ project: row.project, projectsJson: opts.projectsJson });
        if (resolved?.ok !== true) {
          log(`route ${row.ref}: ${resolved?.code ?? "no project directory"}`);
          continue;
        }
        const queued = enqueueCard(stateDir, {
          id: rowId,
          queue_kind: QUEUE_KIND.QUESTION,
          role: QUESTION_LANE_ROLE,
          card: row.ref,
          project: row.project,
          // Row provenance only: the Director prompt signs every board write as
          // `Director`, never as the first discovered role the loop scans for.
          agent: opts.agents[0] ?? "agent",
          target_dir: resolved.dir,
          route: true,
          // The attempt cap reads the dispatch key; a route row has no
          // question, so its stable row id is the key. `question_id` stays as
          // the legacy spelling for a queue written by an earlier release.
          question_id: rowId,
          dispatch_key: rowId,
          title: row.title,
          updated_at: row.updated_at,
        });
        if (queued.ok && queued.coalesced !== true) routed += 1;
      }
      if (routed > 0) log(`route: ${routed} unowned card(s) enqueued for the director`);
    }
  }

  // The director's handoff triage: an accepted producer card whose required
  // handoff has no decision for the current delivery round. It is enqueued
  // after the worker questions and routes: a held worker must never wait behind
  // post-acceptance work.
  if (!opts.dryRun && (pool.capabilities ?? []).includes("question-lane")) {
    const triage = readHandoffTriage(opts, log);
    if (triage.ok && triage.rows.length > 0) {
      let enqueued = 0;
      for (const row of triage.rows) {
        const rowId = `triage:${row.ref}:r${row.round}`;
        if (questionDispatches(stateDir, rowId) >= 2) continue;
        const resolved = resolveWakeDir({
          project: row.project_id,
          projectsJson: opts.projectsJson,
        });
        if (resolved?.ok !== true) {
          log(`triage ${row.ref}: ${resolved?.code ?? "no project directory"}`);
          continue;
        }
        const queued = enqueueCard(stateDir, {
          id: rowId,
          queue_kind: QUEUE_KIND.QUESTION,
          role: "triage",
          card: row.ref,
          project: row.project_id,
          // Row provenance only: the Director prompt signs every board write as
          // `Director`, never as the first discovered role the loop scans for.
          agent: opts.agents[0] ?? "agent",
          target_dir: resolved.dir,
          triage: true,
          question_id: rowId,
          dispatch_key: rowId,
          round: row.round,
          title: row.title,
          updated_at: row.updated_at,
        });
        if (queued.ok && queued.coalesced !== true) enqueued += 1;
      }
      if (enqueued > 0) log(`triage: ${enqueued} accepted handoff(s) enqueued for the director`);
    }
  }

  // The intake lane (0007): a human's free-text work description waits here for
  // the decision lane. It rides poll like the question lane — a decision
  // conversation, not a worker dispatch — and the capability guard keeps an
  // older pool from receiving a row it would treat as a handoff.
  if (!opts.dryRun && (pool.capabilities ?? []).includes("intake-lane")) {
    const pending = readPendingIntake(opts, log);
    if (pending.ok) {
      const result = runIntakeTick({
        requests: pending.rows,
        resolveDir: (project) => resolveWakeDir({ project, projectsJson: opts.projectsJson }),
        enqueue: (row) => enqueueCard(stateDir, row),
        dispatches: (dispatchKey) => questionDispatches(stateDir, dispatchKey),
        adopt: (row) => settleIntakeExhausted(opts, row, log),
        failUnroutable: (row, reason) => settleIntakeUnroutable(opts, row, reason, log),
        agent: opts.agents[0] ?? null,
        log,
      });
      if (result.enqueued > 0) {
        log(`intake: ${result.enqueued} pending request(s) enqueued for the director`);
      }
      if (result.failed > 0) {
        log(
          `intake: ${result.failed} request(s) no supervisor could route — settled failed`,
          { level: "warn" },
        );
      }
    }
  }

  // 0018 / TP-0751 — one-click LLM routing bootstrap requests: collect live
  // host agents/roles/models, synthesize ordered rules via zero-tool primary
  // agent, validate deterministically, and CAS-settle onto the empty rule table.
  if (!opts.dryRun) {
    try {
      await processPendingRoutingBootstraps({ opts, env, stateDir, roleSet, log });
    } catch (err) {
      log(
        `llm bootstrap: pass failed (${err instanceof Error ? err.message : String(err)})`,
        { level: "warn" },
      );
    }
  }

  const registry = opts.dryRun
    ? { version: 1, running: {} }
    : pruneRegistry(loadRegistry(opts.state), isProcessAlive);

  // The claim budget: what the pool can actually run. A pending or processing
  // handoff occupies a slot, so it is neither claimed nor enqueued twice. A
  // question row is a project-session turn, not card work, and is not counted.
  const queued = readCards(stateDir).value.cards.filter(
    (card) =>
      (card.status === QUEUE_STATUS.PENDING || card.status === QUEUE_STATUS.PROCESSING) &&
      String(card.queue_kind ?? QUEUE_KIND.HANDOFF) === QUEUE_KIND.HANDOFF,
  );
  const maxConcurrency = Number(opts.maxConcurrency ?? 8);
  const projectConcurrency = Number(opts.projectConcurrency ?? maxConcurrency);
  const countBy = (rows, key) => {
    const counts = new Map();
    for (const row of rows) {
      const value = String(row?.[key] ?? "");
      if (value !== "") counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return counts;
  };
  // A project's cards now run in separate worktrees, so the per-project cap is
  // counted by project, not by directory. A legacy ledger row without a project
  // falls back to its session key (the shared directory), which is exactly the
  // old behaviour.
  const countByProject = (rows) => {
    const counts = new Map();
    for (const row of rows) {
      const value = String(row?.project ?? row?.project_dir ?? row?.sessionKey ?? row?.target_dir ?? "");
      if (value !== "") counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return counts;
  };
  // No live ledger rows: a card session holds its slot through its queue row,
  // so a pending or processing handoff is the whole load.
  const liveByProject = new Map();
  const queuedByProject = countByProject(queued);
  const budget = Math.max(0, maxConcurrency - queued.length);
  if (budget === 0) {
    log(
      `poll: claim budget is 0 (${queued.length} queued card(s), ` +
        `cap ${maxConcurrency}) — nothing claimed`,
    );
    return 0;
  }

  // One hub per poll pass: the first registration starts (or finds) it, and
  // every later card rides the same connection. A failed start is remembered
  // as a rejection for this pass, so each card defers instead of retrying a
  // broken spawn once per candidate.
  let hubPromise = null;
  const owner = `${opts.actorKind}:${agents[0] ?? "-"}`;
  const watchCards =
    typeof opts.watchCards === "function"
      ? opts.watchCards
      : async (cards) => {
          try {
            hubPromise ??= openCardWatch(opts, { env, log });
            const hub = await hubPromise;
            return await registerCardWatch(opts, cards, { hub, owner });
          } catch (err) {
            return { ok: false, error: err?.message ?? String(err) };
          }
        };
  const stopWatch =
    typeof opts.stopWatch === "function"
      ? opts.stopWatch
      : async (target) => {
          try {
            if (hubPromise === null) return { ok: true, stopped: false };
            const hub = await hubPromise;
            return await stopCardWatch(opts, target, { hub });
          } catch (err) {
            log(`watch-stop failed: ${err?.message ?? String(err)}`);
            return { ok: false, error: err?.message ?? String(err) };
          }
        };

  const pollOpts = { ...opts, roles: roleSet, kindAvailable };
  const admission = createProjectAdmission({
    opts: pollOpts,
    projectConcurrency,
    stateDir,
    workspaceMode: opts.workspace ?? "worktree",
    liveByProject,
    queuedByProject,
    watchCards,
    stopWatch,
    log,
  });
  const dispatch = createQueueDispatch({ opts: pollOpts, config, stateDir, admission, log });

  // An unassigned card is claimed as the Worker role, explicitly. Taking the
  // scan order's first name would hand the public pool to whichever agent
  // happens to be scanned first.
  const defaultAgent = selectWorkerRole(roleSet)?.agent ?? null;

  // A worker holding for an answer still owns its card. If the director releases
  // during that turn, the poll would see a `todo` card and queue a second
  // resume; the pool's busy guard only defers it until the turn ends, when it
  // becomes a duplicate prompt. Skip the card while its worker session runs.
  const { workers } = readWorkerSessions(stateDir);
  const runningCards = new Set();
  for (const [key, record] of Object.entries(workers)) {
    if (!workerRecordIsRunning(record)) continue;
    const parsed = parseWorkerKey(key);
    if (parsed !== null) runningCards.add(String(parsed.card));
  }

  // ADR 0055 — lazily load routing rules once per poll tick (only when at least
  // one ready card has passed Gate 2 admission). Same-round resumes lock the
  // `(actorKind, requestedModel)` recorded in `sessions.state.json` without
  // re-running the semantic router.
  let cachedRoutingConfig = null;
  const getRoutingConfig = () => {
    if (cachedRoutingConfig !== null) return cachedRoutingConfig;
    if (opts.routingConfig !== undefined && opts.routingConfig !== null) {
      cachedRoutingConfig = opts.routingConfig;
      return cachedRoutingConfig;
    }
    cachedRoutingConfig = loadBoardRoutingConfig({ opts, log });
    return cachedRoutingConfig;
  };
  const orderedAvailableKinds = effectiveKindOrder(opts.actorKind, opts.kindOrder).filter((kind) =>
    kindAvailable(kind),
  );
  const routeAdmittedBatch = async (admittedBatch) => {
    const out = new Map();
    const toRoute = [];
    for (const item of admittedBatch) {
      const target = resolveRoleTarget(pollOpts, config, item.action, item.card);
      const round = Number(item.card?.delivery_round ?? item.card?.review_round ?? 1) || 1;
      const locked = resolveSameRoundLock({
        workers,
        identifier: item.action.identifier,
        card: item.card,
        round,
        role: target.role,
        agent: target.role?.agent ?? item.action.agent ?? null,
        kindAvailable,
      });
      if (locked !== null) {
        out.set(item.action.identifier, locked);
        continue;
      }
      toRoute.push({ item, target });
    }
    if (toRoute.length === 0) return out;
    const routingCfg = getRoutingConfig();
    if (!routingCfg || routingCfg.enabledCount === 0 || (routingCfg.rules ?? []).length === 0) {
      for (const { item, target } of toRoute) {
        out.set(item.action.identifier, {
          actorKind: target.actorKind,
          requestedModel: null,
          routingRuleId: null,
          routingReason: null,
        });
      }
      return out;
    }
    const decisions = await routeCardsBatch({
      items: toRoute.map(({ item, target }) => {
        const hydrated = hydrateCardForRouting(opts, item.card, item.action.identifier, log);
        return {
          card: hydrated,
          role: target.role?.agent ?? item.action.agent ?? null,
          installedOn: target.role?.installedOn ?? orderedAvailableKinds,
          availableKinds: orderedAvailableKinds,
          assigneeKind: hydrated?.assignee_kind ?? item.card?.assignee_kind ?? null,
        };
      }),
      rules: routingCfg.rules,
      modelsByKind: routingCfg.modelsByKind ?? null,
      primaryKind: opts.actorKind ?? "claude",
      stateDir,
      invokeRouter: opts.invokeRouter,
      env,
      log,
    });
    for (const { item, target } of toRoute) {
      const dec = decisions.get(item.action.identifier);
      if (dec !== undefined && dec !== null) {
        out.set(item.action.identifier, dec);
      } else {
        out.set(item.action.identifier, {
          actorKind: target.actorKind,
          requestedModel: null,
          routingRuleId: null,
          routingReason: null,
        });
      }
    }
    return out;
  };

  // The event subscriber wakes only for this host's projects; the poll must
  // scan by the same rule or a foreign card would still be claimed and could be
  // commented on and parked by this machine. Read once per tick (the file is
  // small) so a map change applies on the next pass; an unreadable map turns
  // the filter off rather than blinding the loop.
  const localProjects = localProjectIdentities({ projectsJson: opts.projectsJson });
  if (!localProjects.ok) {
    log(
      `poll: ${localProjects.message ?? "the project map is unreadable"}; ` +
        "the local-project filter is off",
      { level: "warn" },
    );
  }
  const isLocalProject = localProjects.ok ? (project) => localProjects.projects.has(project) : null;

  const deps = {
    agents,
    registry,
    config,
    defaultAgent,
    isLocalProject,
    // The role layer the poll's claim identity needs: a card is claimed and
    // dispatched by its assignee's role, not by whoever scanned it first.
    roleSet,
    primaryKind: opts.actorKind ?? null,
    kindOrder: opts.kindOrder ?? null,
    kindAvailable,
    readCandidates: (agent, { claimUnassigned: claimPool }) => {
      // A role that can review but cannot work never takes the public pool:
      // handing it an ordinary card would be a self-review waiting to happen.
      const dedicatedReviewer = roleIsReviewer(roleSet, agent) && !roleIsWorker(roleSet, agent);
      // A dedicated reviewer never takes the public pool, and only sees review
      // cards: handing it an ordinary card would be a self-review waiting to
      // happen.
      const read = runCli(
        opts,
        agent,
        candidateArgs(agent, dedicatedReviewer ? false : claimPool, config.recoverStale),
      );
      if (!read.ok) {
        log(`scan failed for ${agent}: ${read.error}`);
        return [];
      }
      // A card parked on an unanswered question is not offered for a stale
      // re-claim: only the director's answer may move it forward. When the
      // question read failed, the state is unknown — fail closed for the risky
      // class (an `in_progress` stale claim) and keep `todo` cards claimable.
      const found = (read.data.candidates ?? []).filter((candidate) => {
        const ref = String(candidate.identifier ?? "");
        if (runningCards.has(ref)) return false;
        if (deferralGate(deferralCards[ref], deferralNow, candidate.version).blocked) return false;
        if (questionsKnown) return !openQuestionRefs.has(ref);
        return String(candidate.status ?? "") !== STATUS_IN_PROGRESS;
      });
      if (!dedicatedReviewer) return found;
      return found.filter((candidate) => typeof candidate.review_of === "string" && candidate.review_of !== "");
    },
    claim: (identifier, agent, options = {}) => {
      if (opts.dryRun) return { ok: true };
      // `issue claim` is the one claim path: it handles a ready `todo` card and
      // the stale re-claim/takeover that the transition table cannot express.
      // The claim uses the dispatch-resolved target `actorKind` so `claimed_kind`
      // matches the executing worker session (ADR 0052). A planned Worker
      // fallback hands the version its reassignment returned, so the claim
      // cannot land on a row a human edited in between.
      const args = ["issue", "claim", identifier];
      if (options.ifVersion !== undefined) args.push("--if-version", String(options.ifVersion));
      const claimKind =
        typeof options.actorKind === "string" && options.actorKind !== ""
          ? options.actorKind
          : opts.actorKind;
      const claimed = runCli(opts, agent, args, { actorKind: claimKind });
      return claimed.ok
        ? { ok: true }
        : { ok: false, error: claimed.error, ...(claimed.code ? { code: claimed.code } : {}) };
    },
    // The explicit, audited Worker fallback (ADR 0015).
    reassign: (identifier, agent, options = {}) => reassignCard(opts, log, identifier, agent, options),
    dispatch,
    // A card whose role has no available carrying kind must not be claimed: the
    // dispatch would refuse it and the card would sit `in_progress` until the
    // stale recovery. This uses the same role resolution dispatch uses.
    authorize: (action, card) => {
      const target = resolveRoleTarget(
        pollOpts,
        config,
        action,
        card,
      );
      if (target.assignmentMismatch) {
        return {
          ok: false,
          code: DISPATCH_REJECT_REASON.ASSIGNMENT_MISMATCH,
          why: target.assignmentMismatch,
        };
      }
      if (target.actorKind !== null) return { ok: true, actorKind: target.actorKind };
      return {
        ok: false,
        code: DISPATCH_REJECT_REASON.ROLE_NO_PLATFORM,
        why: `role ${target.role?.agent ?? action.agent ?? "?"} is installed on no available kind`,
      };
    },
    admit: admission.admit,
    release: admission.release,
    routeBatch: routeAdmittedBatch,
    recordDefer: (identifier, failure) => deferrals.record(identifier, failure),
    recordClaimRefusal: (identifier, failure) =>
      deferrals.recordClaimRefusal(identifier, failure),
    clearDeferral: (identifier) => deferrals.clear(identifier),
    // A claim that cannot be dispatched goes back to the queue instead of
    // sitting `in_progress` until the board's stale recovery finds it.
    moveBack: (identifier, agent, options = {}) => {
      if (opts.dryRun) return { ok: true, dryRun: true };
      const moveKind =
        typeof options?.actorKind === "string" && options.actorKind !== ""
          ? options.actorKind
          : opts.actorKind;
      const moved = runCli(
        opts,
        agent,
        ["issue", "move", identifier, STATUS_TODO, "--reason", "dispatch failed; the card returned to the queue"],
        { actorKind: moveKind },
      );
      return moved.ok ? { ok: true } : { ok: false, error: moved.error };
    },
    // The execution-fault hold: a card the loop cannot advance is parked as a
    // human-owned decision, never auto-cancelled and never retried forever.
    holdCard: (identifier, { code, reason, blockedReason }) => {
      const bucket =
        blockedReason ??
          (code === DISPATCH_REJECT_REASON.DISPATCH_FAILED
            ? BLOCKED_REASON.RESOURCE
            : BLOCKED_REASON.EXTERNAL);
      return holdOnBoard(opts, log, identifier, { code, reason, blockedReason: bucket });
    },
    limit: budget,
    verb: "enqueued",
    now: () => new Date().toISOString(),
    log,
  };

  log(
    `tick: kind=${opts.actorKind} agents=${agents.join(",")} claim_unassigned=${config.claimUnassigned ? "yes" : "no"} ` +
      `default_agent=${defaultAgent ?? "(scan order)"} ` +
      `recover_stale=${config.recoverStale ? "yes" : "no"} pool=resident ` +
      `budget=${budget} projects_json=${opts.projectsJson}${opts.dryRun ? " (dry-run)" : ""}`,
  );

  const poll = await runPollTick(deps);
  if (!opts.dryRun) saveRegistry(opts.state, registry);
  log(
    `poll: ${poll.actions.length} action(s), ${poll.spawned} enqueued, ${poll.deferred} deferred, ` +
      `${poll.conflicts} refused, ${poll.failed} failed, ` +
      `${poll.skippedNonLocal} skipped (not mapped on this host)`,
  );
  return poll.failed > 0 ? 1 : 0;
}

/**
 * The project directories the lane close-out reconciles: every project map
 * entry that names one, plus every directory the workspace registry names (a
 * record can outlive its map entry, and an orphan lane's directory may be
 * known only from the record).
 *
 * @param {object} opts
 * @param {string} stateDir
 * @param {(project: string) => object|null} entryFor
 * @returns {Array<{dir: string, project: string|null, entry: object|null}>}
 */
function laneSweepProjects(opts, stateDir, entryFor) {
  const projects = [];
  const seen = new Set();
  const add = (dir, project, entry) => {
    if (typeof dir !== "string" || dir.trim() === "") return;
    const key = resolve(dir);
    if (seen.has(key)) return;
    seen.add(key);
    projects.push({ dir: dir.trim(), project: project ?? null, entry: entry ?? null });
  };
  if (typeof opts.projectsJson === "string" && opts.projectsJson !== "") {
    const map = readProjectMapForEdit(opts.projectsJson);
    if (map.ok) {
      for (const entry of map.projects) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
        if (typeof entry.project !== "string" || entry.project === "") continue;
        const target = resolveWakeTarget({ project: entry.project, projectsJson: opts.projectsJson });
        if (target.ok === true) add(target.dir, entry.project, target.entry ?? null);
      }
    }
  }
  for (const record of readWorkspaceRegistry(stateDir).workspaces) {
    add(
      record?.project_dir,
      typeof record?.project === "string" ? record.project : null,
      typeof record?.project === "string" ? entryFor(record.project) : null,
    );
  }
  return projects;
}

/**
 * One patrol pass: read the board once, emit heartbeat alerts and SLA rows,
 * notify. No alert moves a card; no LLM turn starts unless `--patrol-llm=yes`.
 * `--patrol-interval` is a measurement unit, not how often this runs.
 *
 * @param {object} opts
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>} exit code
 */
export async function runPatrolOnce(rawOpts, env = process.env, deps = {}) {
  const opts = refreshOptsSnapshot(rawOpts, env);
  const log = createLogger(opts, env);
  const { config } = resolveLoopConfig(opts, env);
  const stateDir = dirname(String(opts.state));

  // TP-0826 — strictly read-only host data-volume low-watermark check. Runs
  // before the board read so a full disk (`ENOSPC`) that impairs the board
  // still emits a deduplicated operator alert with read-only inspection hints.
  runHostDiskPatrol({
    opts,
    stateDir,
    env,
    log,
    notify: deps.notify ?? null,
    disk: deps.disk,
    statfs: deps.statfs,
    exists: deps.exists,
    now: deps.now,
    platform: deps.platform,
    dryRun: opts.dryRun === true,
  });

  // The two SLA settings a deployment has to get right are stated up front: a
  // mis-set leader identity silently changes which events count as "the leader
  // acted", and a missing peer marker silently disables half a contract.
  log(
    `sla: leader=${opts.slaLeader === null ? "board-authority(author_kind=human)" : opts.slaLeader} ` +
      `last_ok=${opts.slaLastOk} peer=${opts.slaPeer === null ? "not configured (dependency registered)" : opts.slaPeer}`,
  );

  const read = readBoard(opts, log);
  if (!read.ok) return 1;
  const tasks = read.data.tasks ?? [];

  // The judgements below this line are about live cards only — the read above
  // is the active scope. Cleanup is the one exception: a workspace record, a
  // deferral entry and a landing hold all outlive their card, so the loop's own
  // files name the terminal cards the sweep has to judge. One batched read of
  // exactly those refs, never a page of board history; a failed read leaves the
  // active set in place, and an unknown card is treated as live — cleanup is
  // skipped, never wrongly performed.
  const cleanupTasks = [...tasks];
  // A ref the loop's own files name but the board does not return is a card
  // that no longer exists. Only a *complete* read earns that verdict: a failed
  // or capped read leaves every unseen ref unknown, and an unknown card keeps
  // its lane. This is the set the orphan cleanup is allowed to act on.
  const absentRefs = new Set();
  // A dry run performs no cleanup, so it has no reason to ask for the terminal
  // cards cleanup would judge.
  if (opts.dryRun !== true) {
    const localRefs = collectLocalBoardRefs(stateDir);
    const named = readBoardRefs(opts, localRefs, log);
    if (named.ok) {
      const seen = new Set(tasks.map((task) => task?.identifier));
      for (const task of named.tasks) {
        if (!seen.has(task?.identifier)) cleanupTasks.push(task);
      }
      if (!named.capped) {
        const returned = new Set(named.tasks.map((task) => task?.identifier));
        for (const ref of localRefs) {
          if (!seen.has(ref) && !returned.has(ref)) absentRefs.add(ref);
        }
      }
    }
  }

  // Terminal cards' worktrees are removed here, not when a turn completes: the
  // reviewer may still need the tree after delivery. A path still named by a
  // queued (pending or processing) row is left alone.
  const deferrals = deferralRecorderFor(opts, stateDir, log);
  const queueRows = readCards(stateDir).value.cards;
  const patrolNowMs = typeof deps.now === "function" ? deps.now() : Date.now();
  const patrolNowIso = new Date(patrolNowMs).toISOString();
  // TP-0862 — 30-minute silent timeout breaker for settled waiting-hold cards
  // (`in_progress` + `meta.heartbeat_waiting=yes` + no active queue row +
  // heartbeat silent > 30m). Trips before recovery & poll so `poll --recover-stale`
  // never resets the waiting clock.
  const waitingHoldBreaker = tripExpiredWaitingHolds({
    opts,
    tasks,
    queueRows,
    nowMs: patrolNowMs,
    dryRun: opts.dryRun === true,
    log,
    ...(deps.waitingHoldBreaker ?? {}),
  });
  const trippedWaitingRefs = new Set(
    waitingHoldBreaker.tripped.map((item) => String(item.identifier ?? "")),
  );
  // TP-0862 — bounded cross-session auto-recovery for `agent_no_delivery`
  // blocked cards (≤ 2 retries per delivery round, with backoff, only when
  // old session exited, card worktree has no uncommitted changes, and no
  // background child processes are alive). Runs in patrol before workflow/poll.
  const noDeliveryRecovery = recoverNoDeliveryCards({
    opts,
    stateDir,
    tasks,
    queueRows,
    nowMs: patrolNowMs,
    dryRun: opts.dryRun === true,
    log,
    ...(deps.noDeliveryRecovery ?? {}),
  });
  const recoveredNoDeliveryRefs = new Set(
    noDeliveryRecovery.recovered.map((item) => String(item.identifier ?? "")),
  );
  // TP-0862 — prominent blocked-card summary grouped by reason & oldest stall
  // age, with an explicit warning when `--notify` is unconfigured.
  const remainingTasks = tasks
    .filter((task) => !recoveredNoDeliveryRefs.has(String(task?.identifier ?? "")))
    .map((task) =>
      trippedWaitingRefs.has(String(task?.identifier ?? ""))
        ? {
            ...task,
            status: STATUS_BLOCKED,
            blocked_reason: BLOCKED_REASON.WORKER_NO_DELIVERY,
            blocked_at: patrolNowIso,
            status_changed_at: patrolNowIso,
          }
        : task,
    );
  const blockedSummary = summarizeBlockedByReason(remainingTasks, patrolNowMs);
  if (blockedSummary.total > 0) {
    const notifyConfigured = typeof opts?.notify === "string" && opts.notify.trim() !== "";
    const formatted = formatBlockedSummary(blockedSummary, { notifyConfigured });
    log(`patrol: blocked summary — ${formatted.summaryLine}`, {
      level: "warn",
      event: "blocked_summary",
      total: blockedSummary.total,
      oldest_age_ms: blockedSummary.oldest_age_ms,
      by_reason: blockedSummary.by_reason,
      notify_configured: notifyConfigured,
    });
    if (formatted.noNotifyWarning !== null) {
      log(`patrol: ${formatted.noNotifyWarning}`, {
        level: "warn",
        event: "blocked_no_notify",
        total: blockedSummary.total,
        by_reason: blockedSummary.by_reason,
      });
    }
  }
  const busyPaths = new Set(
    queueRows
      .filter((card) => card.status === QUEUE_STATUS.PENDING || card.status === QUEUE_STATUS.PROCESSING)
      .map((card) => card.target_dir),
  );
  if (opts.dryRun !== true) {
    const entryFor = (project) => {
      const target = resolveWakeTarget({ project, projectsJson: opts.projectsJson });
      return target.ok === true ? (target.entry ?? null) : null;
    };
    sweepWorkspaces({
      stateDir,
      tasks: cleanupTasks,
      absentRefs,
      isBusy: (path) => busyPaths.has(path),
      entryFor,
      strategy: opts.landing ?? "integration",
      log,
    });
    // The reality side: registrations git still carries and lane trees no
    // record names any more. It runs after the record sweep so a record the
    // sweep already resolved is not judged twice.
    const sweepProjects = laneSweepProjects(opts, stateDir, entryFor);
    const laneCloseout = sweepLaneArtifacts({
      stateDir,
      tasks: cleanupTasks,
      absentRefs,
      projects: sweepProjects,
      isBusy: (path) => busyPaths.has(path),
      entryFor,
      log,
    });
    if (
      laneCloseout.removed.length > 0 ||
      laneCloseout.repaired.length > 0 ||
      laneCloseout.pruned.length > 0
    ) {
      log(
        `lane closeout: removed ${laneCloseout.removed.length}, repaired ` +
          `${laneCloseout.repaired.length}, pruned ${laneCloseout.pruned.length}, ` +
          `kept ${laneCloseout.kept.length}`,
      );
    }
    // A deferral entry is evidence, not a queue row: terminal cards and streaks
    // past retention are the only ones dropped. An unknown card is kept.
    const ledger = readDeferralLedger(stateDir);
    const pruned = pruneDeferrals(ledger.value, { tasks: cleanupTasks, nowMs: Date.now() });
    for (const drop of pruned.dropped) {
      log(`deferral: dropping ${drop.identifier} (${drop.why})`);
    }
    if (pruned.dropped.length > 0) writeDeferralLedger(stateDir, pruned.ledger);
    // The landing-hold ledger follows the same rule: a hold is evidence about
    // one card on one round, so a terminal card, a reworked round or an old
    // streak is history. The clean-merge clear is the normal removal. A terminal
    // `unlanded` hold is the one kind that outlives its card by design, so it is
    // judged against git: once its delivery-round lane is on `merge_ref` (or the
    // branch is gone) the record is stale and goes; an unmerged lane, or a git
    // that cannot answer, keeps it.
    const holds = readLandingHoldLedger(stateDir);
    const prunedHolds = pruneLandingHolds(holds.value, {
      tasks: cleanupTasks,
      nowMs: Date.now(),
      unlandedSettled: (entry, task) =>
        unlandedHoldSettled({ stateDir, entry, task, projectsJson: opts.projectsJson }),
    });
    for (const drop of prunedHolds.dropped) {
      log(`landing-hold: dropping ${drop.identifier} (${drop.why})`);
    }
    if (prunedHolds.dropped.length > 0) {
      writeLandingHoldLedger(stateDir, prunedHolds.ledger);
    }

    // The stall watchdog: the symptom layer over every non-terminal card. The
    // patrol is the seam that already holds the board snapshot, the queue and
    // the landing holds, so the decision and the card notice cost no extra
    // read — except for `todo` cards already past the 60-minute no-progress
    // bound, where we walk open `blocks` dependencies once so dependency-held
    // cards (including `canceled` deadlocks) become `dependency_stall` with
    // actionable blocker guidance instead of `unknown_stall`.
    const stallNow = Date.now();
    const activeHolds = activeLandingHolds(holds.value);
    const heldRefs = new Set(activeHolds.map((entry) => String(entry?.identifier ?? "")));
    const liveQueueRefs = new Set(
      queueRows
        .filter((row) => row?.status === QUEUE_STATUS.PENDING || row?.status === QUEUE_STATUS.PROCESSING)
        .map((row) => String(row?.card ?? "")),
    );
    const agedTodos = tasks.filter((task) => {
      if (task?.status !== STATUS_TODO || isContainer(task)) return false;
      const ref = String(task?.identifier ?? "");
      if (ref === "" || task?.live_session === true || heldRefs.has(ref) || liveQueueRefs.has(ref)) {
        return false;
      }
      let newest = null;
      for (const value of [task.status_changed_at, task.heartbeat_at, task.claimed_at, task.created_at]) {
        const at = typeof value === "string" && value.trim() !== "" ? Date.parse(value) : Number.NaN;
        if (Number.isFinite(at) && (newest === null || at > newest)) newest = at;
      }
      return newest !== null && Math.max(0, stallNow - newest) >= STALL_NO_PROGRESS_MS;
    });
    const blockersByRef = new Map();
    if (agedTodos.length > 0) {
      const walked = walkTodoDependencies({
        opts,
        tasks,
        todoCards: agedTodos,
        read: (args) => runCli(opts, BOARD_ACTOR_ID, args, { actorKind: SYSTEM_KIND }),
      });
      for (const row of walked.blocked) {
        blockersByRef.set(row.ref, row.roots);
      }
    }
    const stalls = planStalls({
      tasks: remainingTasks,
      queueRows,
      landingHolds: activeHolds,
      blockersByRef,
      now: stallNow,
    });
    const announced = announceStalls({
      stateDir,
      records: stalls,
      // A truncated read is a page, not the board: a card missing from it is
      // not evidence of recovery, so the marker is kept until a complete read.
      complete: read.truncated !== true,
      log,
      invoke: (args, options = {}) =>
        runCli(opts, BOARD_ACTOR_ID, args, { actorKind: SYSTEM_KIND, ...options }),
    });
    if (announced.commented > 0 || announced.cleared > 0) {
      log(
        `stall: ${announced.commented} notice(s) written, ${announced.cleared} cleared ` +
          `(${stalls.length} active)`,
      );
    }
    const prunedStalls = pruneStallLedger(readStallLedger(stateDir).value, { nowMs: Date.now() });
    for (const drop of prunedStalls.dropped) log(`stall: dropping ${drop.identifier} (${drop.why})`);
    if (prunedStalls.dropped.length > 0) writeStallLedger(stateDir, prunedStalls.ledger);

    // TP-0585 — the runtime directories' lifecycle: each project's
    // `.meerkat/<id>/` and the loop state dir's debris. Liveness is the
    // advisory lock's verdict first, then the board's, then the orphan TTL —
    // never an age guess about a dir something may be using. One count line
    // per round, even when it is all zeroes: a silent sweeper is indistinguishable
    // from a dead one.
    if (opts.runtimeGc !== false) {
      const gc = sweepRuntimeDirs({
        stateDir,
        projects: sweepProjects,
        tasks: cleanupTasks,
        absentRefs,
      });
      log(
        `runtime_gc: dirs=${gc.scanned} kept_locked=${gc.kept_locked} kept_active=${gc.kept_active} ` +
          `reclaimed=${gc.reclaimed} orphaned=${gc.orphaned} artifacts=${gc.artifacts} unreadable=${gc.unreadable}`,
      );
    }
  }

  // A stale patrol turn must not act on a card that is parked on an unanswered
  // question: the director is the only middle rung, and the worker will be
  // resumed by its answer. The read is made only when the LLM patrol is on.
  const openQuestionRefs = new Set();
  if (config.patrolLlm === true) {
    const open = readOpenQuestions(opts, log);
    if (open.ok) for (const row of open.rows) openQuestionRefs.add(String(row.ref));
  }

  // A patrol LLM turn claims and dispatches, so it needs the same role layer the
  // poll loads: the card's assignee selects the executing role (ADR 0015). It is
  // read only when a turn can start.
  const patrolRoleSet =
    config.patrolLlm === true
      ? (opts.roles ??
        loadRoles({
          home: typeof opts.home === "string" ? opts.home : null,
          primaryKind: opts.actorKind,
          kindOrder: opts.kindOrder,
          explicitDir: opts.rolesDir ?? null,
        }))
      : null;
  const patrolKindAvailable =
    patrolRoleSet === null ? null : (opts.kindAvailable ?? ((kind) => isKindAvailable(kind, { env })));
  const patrolDefaultAgent =
    patrolRoleSet === null ? null : (selectWorkerRole(patrolRoleSet)?.agent ?? null);

  const patrol = await runPatrolTick({
    tasks: remainingTasks,
    config,
    spawnPatrol: async (alert) => {
      if (opts.dryRun) return { ok: false };
      if (openQuestionRefs.has(String(alert.identifier))) {
        log(
          `patrol: ${alert.identifier} — parked on an unanswered question; notify-only, no LLM turn`,
        );
        return { ok: false };
      }
      // The LLM lane needs a resident session to run in. Without one the
      // alert stays notify-only — no card is claimed, no process is started.
      const pool = poolStatus({ opts, isAlive: isProcessAlive });
      if (!pool.live) {
        log(`patrol: ${alert.identifier} — no resident session pool; notify-only, no LLM turn`);
        return { ok: false };
      }
      const task = tasks.find((entry) => entry.identifier === alert.identifier) ?? null;
      const project = typeof (task?.project_id ?? task?.project) === "string"
        ? String(task.project_id ?? task.project).trim()
        : "";
      if (project === "") {
        log(`patrol: ${alert.identifier} — the card names no project; notify-only, no LLM turn`);
        return { ok: false };
      }
      const target = resolveWakeTarget({ project, projectsJson: opts.projectsJson });
      if (target.ok !== true) {
        const first = String(target.message ?? "").split("\n")[0];
        log(`patrol: ${alert.identifier} — ${target.code}: ${first}; notify-only, no LLM turn`);
        return { ok: false };
      }
      const projectDir = target.dir;
      // The identity decision comes first: the card's **assignee** — not the
      // holder that happened to scan it — selects the executor (ADR 0015). A
      // stale_same card whose route moved off the holder, a human card, and a
      // review card with no reviewer-lane assignee are deferred here, before any
      // workspace or brief watch exists.
      const claimPlan = planPatrolClaim(task, {
        ageMs: alert.ageMs,
        roleSet: patrolRoleSet,
        primaryKind: opts.actorKind ?? null,
        kindOrder: opts.kindOrder ?? null,
        kindAvailable: patrolKindAvailable,
        defaultAgent: patrolDefaultAgent,
        scanAgent: alert.agent ?? opts.agents[0] ?? null,
      });
      if (claimPlan.kind === "defer") {
        log(`patrol: defer ${alert.identifier} (${claimPlan.why}); notify-only, no LLM turn`);
        return { ok: false };
      }
      const action = { identifier: alert.identifier, agent: claimPlan.agent };
      const prepared = prepareDispatchTarget({
        stateDir,
        workspaceMode: opts.workspace ?? "worktree",
        target,
        projectDir,
        card: task,
        identifier: alert.identifier,
        log,
      });
      // The patrol is the second admission site. A card-scoped failure counts
      // the same streak the poll counts, and parks at the same bound.
      const patrolWatchCards =
        typeof opts.watchCards === "function"
          ? opts.watchCards
          : (cardsToWatch, options) => registerCardWatch(opts, cardsToWatch, options);
      const patrolStopWatch =
        typeof opts.stopWatch === "function"
          ? opts.stopWatch
          : (watchTarget) => stopCardWatch(opts, watchTarget);
      const settlement = {
        stateDir,
        log,
        deferrals,
        hold: (identifier, payload) => holdOnBoard(opts, log, identifier, payload),
        release: (identifier, payload) => releaseOnBoard(opts, log, identifier, payload),
        stopWatch: patrolStopWatch,
        discard: (workspace) => discardWorkspace({ stateDir, workspace }),
      };
      if (prepared.ok !== true) {
        await recordPatrolAdmissionFailure(settlement, {
          identifier: alert.identifier,
          // The same fold the poll's admission names: one ledger code for the
          // unusable lane, the `WORKSPACE_*` cause kept in the prose.
          code: DISPATCH_REJECT_REASON.ADMISSION_WORKSPACE,
          reason: prepared.why,
          round: Number(task?.delivery_round ?? 1),
          version: Number.isInteger(task?.version) ? task.version : null,
          blockedReason: BLOCKED_REASON.EXTERNAL,
        });
        log(`patrol: ${alert.identifier} — ${prepared.why}; notify-only, no LLM turn`);
        return { ok: false };
      }
      const targetDir = prepared.targetDir;

      // Same gate as poll: register the brief watch before the claim. The hub
      // writes the first snapshot synchronously, and a terminal card opens no
      // stream — that card is not claimed.
      const cards = briefCards(targetDir, alert.identifier, task?.review_of);
      // The registration to undo if the claim is refused, and only when this
      // pass created it; a covered/reused watch belongs to another owner. It is
      // addressed by a card the hub actually registered.
      let owned = null;
      if (opts.dryRun !== true) {
        const watched = await patrolWatchCards(cards, {
          owner: `${opts.actorKind}:${action.agent}`,
        });
        if (watched.ok !== true) {
          const reason =
            `card brief watch failed: ${watched.error ?? "unknown error"}`;
          await recordPatrolAdmissionFailure(settlement, {
            identifier: alert.identifier,
            code: DISPATCH_REJECT_REASON.ADMISSION_BRIEF_WATCH_FAILED,
            reason,
            round: Number(task?.delivery_round ?? 1),
            version: Number.isInteger(task?.version) ? task.version : null,
            blockedReason: BLOCKED_REASON.EXTERNAL,
          });
          // The admission is what failed; the reservation this pass made goes
          // with it.
          if (prepared.created) discardWorkspace({ stateDir, workspace: prepared.workspace });
          log(`patrol: ${alert.identifier} — ${reason}; notify-only, no LLM turn`);
          return { ok: false };
        }
        if (watched.running === false) {
          // The hub wrote the final brief and opened no stream: terminal, not stuck.
          if (prepared.created) discardWorkspace({ stateDir, workspace: prepared.workspace });
          log(
            `patrol: ${alert.identifier} — card is already terminal ` +
              `(${watched.reason ?? "terminal"}); notify-only, no LLM turn`,
          );
          return { ok: false };
        }
        if (watched.owned === true) {
          const registered = Array.isArray(watched.cards)
            ? watched.cards.find(
                (entry) => typeof entry?.ref === "string" && typeof entry?.path === "string",
              )
            : undefined;
          if (registered !== undefined) owned = { ref: registered.ref, out: registered.path };
        }
      }

      // Resolve the executing platform (and routing model, ADR 0055) before claiming
      // so `tasks.claimed_kind` matches the worker session platform that will run the card (ADR 0052).
      const patrolOpts = { ...opts, roles: patrolRoleSet, kindAvailable: patrolKindAvailable };
      const patrolCard =
        claimPlan.reassign === undefined
          ? (task ?? { identifier: alert.identifier })
          : { ...task, reassign: claimPlan.reassign };
      const baseTarget = resolveRoleTarget(patrolOpts, config, action, patrolCard);
      const patrolRound = Number(task?.delivery_round ?? 1) || 1;
      const patrolWorkers = readWorkerSessions(stateDir).workers;
      let patrolRouting = resolveSameRoundLock({
        workers: patrolWorkers,
        identifier: alert.identifier,
        card: patrolCard,
        round: patrolRound,
        role: baseTarget.role,
        agent: baseTarget.role?.agent ?? action.agent ?? null,
        kindAvailable: patrolKindAvailable,
      });
      if (patrolRouting === null) {
        const patrolRoutingCfg =
          opts.routingConfig ?? loadBoardRoutingConfig({ opts: patrolOpts, log });
        if (patrolRoutingCfg && patrolRoutingCfg.enabledCount > 0 && (patrolRoutingCfg.rules ?? []).length > 0) {
          const patrolAvailable = effectiveKindOrder(opts.actorKind, opts.kindOrder).filter((k) =>
            patrolKindAvailable(k),
          );
          const hydratedPatrolCard = hydrateCardForRouting(opts, patrolCard, alert.identifier, log);
          const patrolDecisions = await routeCardsBatch({
            items: [
              {
                card: hydratedPatrolCard,
                role: baseTarget.role?.agent ?? action.agent ?? null,
                installedOn: baseTarget.role?.installedOn ?? patrolAvailable,
                availableKinds: patrolAvailable,
                assigneeKind:
                  hydratedPatrolCard?.assignee_kind ??
                  patrolCard?.assignee?.kind ??
                  patrolCard?.assignee_kind ??
                  null,
              },
            ],
            rules: patrolRoutingCfg.rules,
            modelsByKind: patrolRoutingCfg.modelsByKind ?? null,
            primaryKind: opts.actorKind ?? "claude",
            stateDir,
            invokeRouter: opts.invokeRouter,
            env,
            log,
          });
          patrolRouting = patrolDecisions.get(alert.identifier) ?? null;
        }
      }
      const roleTarget = resolveRoleTarget(patrolOpts, config, action, patrolCard, patrolRouting);

      // A Worker fallback is a **formal reassignment first**, exactly as the
      // poll does it (ADR 0015); a plain claim runs as the planned assignee.
      const claimed = claimPatrolCard(opts, log, alert.identifier, claimPlan, {
        ifVersion: Number.isInteger(task?.version) ? task.version : undefined,
        ...(typeof roleTarget.actorKind === "string" && roleTarget.actorKind !== ""
          ? { actorKind: roleTarget.actorKind }
          : {}),
      });
      if (!claimed.ok) {
        if (prepared.created) discardWorkspace({ stateDir, workspace: prepared.workspace });
        log(
          `patrol: ${claimed.phase === "reassign" ? "reassign" : "claim"} refused ` +
            `${alert.identifier} (${claimed.error ?? "conflict"}) — not dispatching`,
          claimed.phase === "reassign" ? { level: "warn" } : undefined,
        );
        if (owned !== null) await patrolStopWatch(owned);
        return { ok: false };
      }
      // The claim is taken, but the card is not dispatched yet: the streak is
      // cleared only after `enqueueCard` succeeds. Clearing here would reset a
      // post-claim dispatch failure to one on every pass (the early returns
      // below re-record), so the card would retry forever instead of parking.
      const round = task?.delivery_round ?? 1;
      const {
        role,
        agentRole,
        handoff,
        worker_key,
        actorKind,
        requested_model,
        routing_rule_id,
        routing_reason,
        executorReady,
      } = buildHandoffRow({
        opts: patrolOpts,
        config,
        action,
        // The stale read still names the old assignee; the planned Worker
        // fallback is the deliberate re-route the reassignment just landed, so
        // the defence-in-depth check must see it.
        card: patrolCard,
        projectDir,
        round,
        routing: patrolRouting,
      });
      if (!executorReady) {
        log(
          `patrol: [${DISPATCH_REJECT_REASON.REVIEWER_ROLE_MISSING}] ${alert.identifier} needs a ` +
            `reviewer-lane assignee; ${action.agent} is not one — not dispatching`,
        );
        return settlePatrolDispatchFailure(settlement, {
          identifier: alert.identifier,
          reason: `${action.agent} is not a reviewer-lane assignee`,
          round,
          owned,
          workspace: prepared.workspace,
          workspaceCreated: prepared.created,
        });
      }
      if (actorKind === null) {
        log(
          `patrol: [${DISPATCH_REJECT_REASON.ROLE_NO_PLATFORM}] no available platform carries ` +
            `${action.agent}'s role — not dispatching ${alert.identifier}`,
        );
        return settlePatrolDispatchFailure(settlement, {
          identifier: alert.identifier,
          reason: `no available platform carries ${action.agent}'s role`,
          round,
          owned,
          workspace: prepared.workspace,
          workspaceCreated: prepared.created,
        });
      }
      const identity = reviewIdentityOf(task);
      const queued = enqueueCard(stateDir, {
        card: alert.identifier,
        role,
        agent: action.agent,
        agent_role: agentRole,
        actor_kind: actorKind,
        requested_model: requested_model ?? null,
        routing_rule_id: routing_rule_id ?? null,
        routing_reason: routing_reason ?? null,
        project,
        project_dir: projectDir,
        target_dir: targetDir,
        workspace: prepared.workspace,
        round,
        worker_key,
        handoff,
        task_id: task?.id ?? null,
        review_of: identity.originalRef,
        review_round: identity.auditedRound,
      });
      if (!queued.ok) {
        log(`patrol: could not enqueue ${alert.identifier}: ${queued.error}`);
        return settlePatrolDispatchFailure(settlement, {
          identifier: alert.identifier,
          reason: `could not enqueue the handoff: ${queued.error ?? "unknown error"}`,
          round,
          owned,
          workspace: prepared.workspace,
          workspaceCreated: prepared.created,
        });
      }
      // Admission is proven: the card is no longer deferred.
      deferrals.clear(alert.identifier);
      log(`patrol: enqueued ${alert.identifier} for ${action.agent} in ${targetDir}`);
      return { ok: true };
    },
    notify: opts.dryRun ? () => {} : notifyReal(opts, log),
    now: () => new Date().toISOString(),
    log,
  });
  log(`patrol: ${patrol.alerts.length} alert(s), ${patrol.spawns} LLM turn(s)`);

  const sla = await runSlaPass(opts, log, opts.patrolInterval);
  // A failed SLA read is a failed pass: the alternative is a patrol that looks
  // quiet because it never asked. The legacy heartbeat alerts above already ran.
  return sla.ok ? 0 : 1;
}

/**
 * One workflow pass: ask the board for the plan (`issue reconcile --workflow`)
 * and apply its review actions. The board decides; this pass writes, attributed
 * to `taskd`. A review card is closed last so a crash mid-pass is recoverable.
 *
 * @param {object} opts
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>} exit code
 */
export async function runWorkflowOnce(rawOpts, env = process.env) {
  const opts = refreshOptsSnapshot(rawOpts, env);
  const log = createLogger(opts, env);
  const { config } = resolveLoopConfig(opts, env);
  // "Reviewer is also a worker" is a property of the discovered role, never of
  // the writer identity the unit happens to run as.
  const roleSet = opts.roles ?? loadRoles({
    home: typeof opts.home === "string" ? opts.home : null,
    primaryKind: opts.actorKind,
    kindOrder: opts.kindOrder,
    explicitDir: opts.rolesDir ?? null,
  });
  const defaultAssignee = defaultReviewerAgent(roleSet);
  const assigneeIsWorker = defaultAssignee !== null && roleIsWorker(roleSet, defaultAssignee);

  // The channel is the one that writes cards, so its policy is stated up
  // front: a deployment must never have to infer who reviews or who closes a
  // review card from a quiet board.
  log(
    `workflow: ${config.workflow ? "on" : "off"} ` +
      `assignee=${defaultAssignee === null ? "no reviewer-lane role" : `${defaultAssignee}${assigneeIsWorker ? " (also a worker)" : ""}`} ` +
      `max_actions=${config.maxActions} ` +
      `review_aging=${Math.round(config.reviewAgingMs / 60_000)}m`,
  );
  if (!config.workflow) {
    if (defaultAssignee !== null) {
      log(
        `warning: reviewer-lane role ${defaultAssignee} is installed but workflow is off — ` +
          "no review card will be dispatched",
      );
    }
    return 0;
  }
  if (defaultAssignee === null) {
    log(
      "warning: reviewer_role_unavailable — no installed reviewer-lane role; review-card dispatch is paused",
    );
  }
  config.assignee = defaultAssignee;

  // Warn once when the catalog default is also a worker — the review lane and
  // the work lane share one identity.
  if (defaultAssignee !== null && roleIsWorker(roleSet, defaultAssignee)) {
    log(
      `warning: reviewer ${defaultAssignee} is also a worker — the review lane and the work lane ` +
        "share one identity; a dedicated reviewer keeps the two apart",
    );
  }
  const result = await runWorkflowPass(opts, config, log);
  return result?.failed > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// The tick — the supervisor runs the deterministic passes in-process
// ---------------------------------------------------------------------------

/**
 * Run one tick: take the single-flight lock, then run
 * `patrol → workflow → poll` in this process. Poll is last so a review card
 * dispatched in this tick can be claimed immediately. No agent is spawned here;
 * the resident pool opens worker/reviewer/director sessions from the queue.
 */
export async function runContinue(opts, deps = {}) {
  const log = deps.log ?? createLogger(opts);
  const continueEnabled = deps.continueEnabled ?? true;
  const isAlive = deps.isAlive ?? isProcessAlive;
  const now = deps.now ?? Date.now;
  const onSkip = deps.onSkip ?? null;
  const onAcquired = deps.onAcquired ?? null;
  const env = deps.env ?? process.env;
  const runPatrol = deps.runPatrol ?? runPatrolOnce;
  const runWorkflow = deps.runWorkflow ?? runWorkflowOnce;
  const runPoll = deps.runPoll ?? runPollOnce;

  if (!continueEnabled) {
    log("tick: disabled (--continue=no)");
    return 0;
  }

  if (deps.requirePool === true) {
    const pool = (deps.poolStatus ?? poolStatus)({ opts, isAlive, now });
    if (!pool.live) {
      log(
        `tick: event dispatch skipped — no resident session pool (${pool.reason ?? UNKNOWN_VALUE}); ` +
          "worker dispatch paused",
      );
      return 0;
    }
  }

  if (opts.dryRun) {
    log(
      `tick: would run patrol → workflow${deps.requirePool === true ? "" : " → poll"} ` +
        `on ${opts.actorKind}`,
    );
    return 0;
  }

  const maxAgeMs = Math.max(2 * opts.continueInterval * 1000, 2 * 60 * 60 * 1000);
  let lock;
  try {
    lock = acquireContinueLock(opts.continueState, { isAlive, now, maxAgeMs });
  } catch (err) {
    log(`tick: could not take the lock (${err.message}) — skipping`);
    return 1;
  }
  if (!lock.acquired) {
    const holder = lock.holder;
    const who = holder === null ? "another tick is starting" : `previous tick pid ${holder.pid} still running`;
    log(`tick: skipped — ${who}`);
    onSkip?.(holder);
    return 0;
  }
  onAcquired?.(lock.holder);

  try {
    await runPatrol(opts, env);
    await runWorkflow(opts, env);
    await runPoll(opts, env);
    return 0;
  } catch (err) {
    log(`tick: pass failed: ${err.message}`, { level: "error" });
    return 1;
  } finally {
    releaseContinueLock(opts.continueState);
  }
}

/**
 * One tick with the real per-kind config and logger.
 */
export async function runContinueOnce(rawOpts, env = process.env, hooks = {}) {
  const opts = refreshOptsSnapshot(rawOpts, env);
  const log = createLogger(opts, env);
  const { continueEnabled } = resolveLoopConfig(opts, env);
  return runContinue(opts, {
    log,
    env,
    continueEnabled,
    requirePool: hooks.requirePool === true,
    onSkip: hooks.onSkip,
    onAcquired: hooks.onAcquired,
  });
}

const PASSES = Object.freeze({
  patrol: runPatrolOnce,
  workflow: runWorkflowOnce,
  poll: runPollOnce,
});

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>}
 */
export function main(argv, env = process.env, io = {}) {
  const out = io.out ?? ((text) => process.stdout.write(text));
  const err = io.err ?? ((text) => process.stderr.write(text));
  const [pass, ...rest] = argv;
  if (pass === undefined || pass === "--help" || pass === "-h") {
    out(PASS_USAGE);
    return Promise.resolve(0);
  }
  const run = PASSES[pass];
  if (run === undefined) {
    err(`passes: unknown pass ${JSON.stringify(pass)}\n${PASS_USAGE}`);
    return Promise.resolve(2);
  }
  return runEntry(pass, rest, env, run);
}

if (isEntryPoint(import.meta.url)) {
  installEntryCrashGuard("passes");
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
