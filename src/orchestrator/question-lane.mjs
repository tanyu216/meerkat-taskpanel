/**
 * Director-lane question, route, triage, replan, checkpoint, and intake
 * routing for `Session pool`.
 *
 * Extracted from `session.mjs` as a deep internal module: groups pending
 * decision rows by project directory, enforces project concurrency and lane
 * pool bounds, drives the project's `Director lane` session, verifies live
 * board settlement, and handles retry backoff / exhaustion parks.
 *
 * Node builtins only; no network, no dependencies.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import { BLOCKED_REASON } from "../foundation/board-vocabulary.mjs";
import { DIRECTOR_ACTOR_ID, DIRECTOR_SKILL_NAME } from "../foundation/constants.mjs";
import { isAbsoluteForPlatform } from "../foundation/fs-atomic.mjs";
import { QUEUE_KIND, QUEUE_STATUS, SESSION_DEFAULTS } from "../foundation/loop-state.mjs";
import { loadRoles, skillFingerprint, skillLoadMode } from "../foundation/roles.mjs";
import { buildDirectorSystemPrompt, buildQuestionPrompt } from "../foundation/scheduling.mjs";
import { settleIntakeExhausted } from "./board-port.mjs";
import {
  claimCards,
  completeCards,
  dispatchFenceOf,
  isQuestionRow,
  readCards,
  requeueCards,
} from "./queue.mjs";
import { isWorkerKey } from "./worker-session.mjs";

export const QUESTION_BATCH_MAX = 8;
export const QUESTION_RETRY_BACKOFF_MS = 30_000;
export const DIRECTOR_MAX_ATTEMPTS = 2;

/** @param {() => number} now */
function nowIso(now) {
  return new Date(now()).toISOString();
}

/**
 * Create the `Director lane` decision router for a `Session pool`.
 *
 * @param {{
 *   opts: object,
 *   stateDir: string,
 *   sessions: Map<string, object>,
 *   projectConcurrency: number,
 *   poolMax: number,
 *   now?: () => number,
 *   log?: (line: string, meta?: object) => void,
 *   cpuGatePaused: (pendingRows: number) => boolean,
 *   diskGatePaused?: (pendingRows: number) => boolean,
 *   ensureSession: (key: string, options: object) => Promise<object>,
 *   closeEntry: (entry: object, options?: object) => Promise<unknown>,
 *   ensureOpener: (entry: object, opener: object|null, fingerprint?: string|null) => Promise<{ok: boolean}>,
 *   questionOutcome?: Function|null,
 *   routeOutcome?: Function|null,
 *   triageOutcome?: Function|null,
 *   replanOutcome?: Function|null,
 *   checkpointOutcome?: Function|null,
 *   intakeOutcome?: Function|null,
 *   applyCheckpointEpoch: (row: object, decision: string) => void,
 *   noteTriageFailed: (ref: string, reason: string) => void,
 *   holdEvolutionNoPlan: (row: object, reason: string) => void,
 *   parkCard: (ref: string, reason: string, blockedReason: string) => void,
 * }} deps
 */
export function createQuestionLane(deps) {
  const {
    opts,
    stateDir,
    sessions,
    projectConcurrency,
    poolMax,
    now = Date.now,
    log = () => {},
    exists = existsSync,
    cpuGatePaused,
    diskGatePaused = () => false,
    ensureSession,
    closeEntry,
    ensureOpener,
    questionOutcome = null,
    routeOutcome = null,
    triageOutcome = null,
    replanOutcome = null,
    checkpointOutcome = null,
    intakeOutcome = null,
    applyCheckpointEpoch,
    noteTriageFailed,
    holdEvolutionNoPlan,
    parkCard,
    onEntryIdle = null,
  } = deps;

  const readProjectConcurrency =
    typeof projectConcurrency === "function"
      ? projectConcurrency
      : projectConcurrency !== undefined
        ? () => Number(projectConcurrency)
        : () => Number(opts?.projectConcurrency ?? SESSION_DEFAULTS.projectConcurrency);
  const readPoolMax =
    typeof poolMax === "function"
      ? poolMax
      : poolMax !== undefined
        ? () => Number(poolMax)
        : () => Number(opts?.sessionPoolMax ?? SESSION_DEFAULTS.poolMax);

  /** Answer the question lane: one project-session turn per directory. */
  async function routeQuestions(rows) {
    if (cpuGatePaused(rows.length)) return 0;
    if (diskGatePaused(rows.length)) return 0;
    const groups = new Map();
    for (const row of rows) {
      const dir = String(row.target_dir ?? "");
      if (dir === "" || !isAbsoluteForPlatform(dir, opts?.platform) || !exists(dir)) {
        completeCards(stateDir, [row.id], {
          status: QUEUE_STATUS.FAILED,
          error: "target_dir missing or not absolute",
        });
        log(`session: question ${row.card} has no usable target_dir (${JSON.stringify(row.target_dir)}) — failed`);
        continue;
      }
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(row);
    }
    let answered = 0;
    const processingByProject = new Map();
    for (const row of readCards(stateDir).value.cards) {
      if (row.status !== QUEUE_STATUS.PROCESSING || isQuestionRow(row)) continue;
      const key = String(row.project ?? row.project_dir ?? row.target_dir ?? "");
      processingByProject.set(key, (processingByProject.get(key) ?? 0) + 1);
    }
    for (const [dir, cards] of groups) {
      const project = String(cards[0]?.project ?? cards[0]?.project_dir ?? dir);
      const projectLive = processingByProject.get(project) ?? 0;
      const currentProjectConcurrency = readProjectConcurrency();
      if (currentProjectConcurrency > 0 && projectLive >= currentProjectConcurrency) {
        log(`session: ${project} is at its project cap — leaving ${cards.length} decision row(s) pending`);
        continue;
      }
      const laneSessions = [...sessions.keys()].filter((key) => !isWorkerKey(key)).length;
      const currentPoolMax = readPoolMax();
      if (!sessions.has(dir) && currentPoolMax > 0 && laneSessions >= currentPoolMax) {
        log(`session: lane session pool is full (${currentPoolMax}) — leaving ${cards.length} decision row(s) pending`);
        continue;
      }
      const roleSet = loadRoles({
        home: opts.home,
        primaryKind: opts.actorKind,
        kindOrder: opts.kindOrder,
        explicitDir: opts.rolesDir ?? null,
      });
      const directorKind = String(
        roleSet?.director?.kind ?? opts.actorKind ?? roleSet?.primaryKind ?? "claude",
      );
      const directorSkillDir =
        roleSet?.director?.exists === true ? (roleSet.director.skillDir ?? null) : null;
      const directorFingerprint = skillFingerprint(directorSkillDir);
      const directorMode = skillLoadMode(directorKind);
      const isInlineMode = directorMode !== "opener" && directorMode !== "none";
      const directorSkillPath =
        isInlineMode &&
        typeof directorSkillDir === "string" &&
        existsSync(join(directorSkillDir, "SKILL.md"))
          ? join(directorSkillDir, "SKILL.md")
          : null;
      const opener =
        directorMode === "opener"
          ? {
              command: `/${DIRECTOR_SKILL_NAME}`,
              flags: `--agent ${DIRECTOR_ACTOR_ID} --actor-kind=${directorKind}`,
              fingerprint: directorFingerprint,
            }
          : null;
      const directorSkillLoaded = isInlineMode ? directorSkillPath !== null : directorSkillDir !== null;
      const directorSystemPrompt = buildDirectorSystemPrompt({
        actorKind: directorKind,
        project,
        dir,
        skillLoaded: directorSkillLoaded,
      });
      let entry = await ensureSession(dir, {
        cwd: dir,
        role: "director",
        actorKind: directorKind,
        skillPath: directorSkillPath,
        systemPrompt: directorSystemPrompt,
      });
      if (entry.busy === true) {
        log(`session: ${dir} is busy — leaving ${cards.length} decision row(s) pending`);
        continue;
      }
      const claimed = claimCards(stateDir, {
        claimedBy: dir,
        pid: process.pid,
        limit: Math.min(QUESTION_BATCH_MAX, cards.length),
        ids: cards.map((row) => row.id),
        queueKind: QUEUE_KIND.QUESTION,
        now: nowIso(now),
      });
      if (!claimed.ok || claimed.cards.length === 0) {
        if (!claimed.ok) log(`session: question claim failed: ${claimed.error}`);
        continue;
      }
      if (
        entry.fresh !== true &&
        typeof directorFingerprint === "string" &&
        entry.openerFingerprint !== directorFingerprint
      ) {
        await closeEntry(entry, { dropSession: true });
        entry = await ensureSession(dir, {
          cwd: dir,
          role: "director",
          actorKind: directorKind,
          skillPath: directorSkillPath,
          systemPrompt: directorSystemPrompt,
        });
      }
      entry.busy = true;
      let outcome;
      try {
        const opened = await ensureOpener(entry, opener, directorFingerprint);
        const charterLoaded =
          opened.ok === true &&
          (isInlineMode ? directorSkillPath !== null : typeof directorFingerprint === "string");
        const fallbackSkillPath =
          !charterLoaded && typeof directorSkillDir === "string"
            ? join(directorSkillDir, "SKILL.md")
            : null;
        const turnIdleMs = Number(opts?.turnIdleMs ?? SESSION_DEFAULTS.turnIdleMs);
        const turnToolMs = Number(opts?.turnToolMs ?? SESSION_DEFAULTS.turnToolMs);
        outcome = await entry.handle.send(
          buildQuestionPrompt(claimed.cards, {
            actorKind: directorKind,
            directorSkillPath: fallbackSkillPath,
            directorSkillLoaded: charterLoaded,
            routing: roleSet?.routing?.text ?? null,
          }),
          { idleTimeoutMs: turnIdleMs, toolTimeoutMs: turnToolMs },
        );
      } finally {
        entry.busy = false;
        entry.lastUsedAt = nowIso(now);
      }
      if (outcome?.ok === true) {
        const settled = [];
        const unsettled = [];
        for (const row of claimed.cards) {
          if (row.intake === true) {
            if (intakeOutcome === null) {
              settled.push(row);
              continue;
            }
            const live = await intakeOutcome({ requestId: row.request_id, row });
            if (live?.ok === true && live.settled !== true) unsettled.push(row);
            else settled.push(row);
            continue;
          }
          if (row.triage === true) {
            if (triageOutcome === null) {
              settled.push(row);
              continue;
            }
            const live = await triageOutcome({
              card: row.card,
              round: row.round ?? row.delivery_round,
              row,
            });
            if (live?.ok === true && live.settled !== true && live.stale !== true) {
              unsettled.push(row);
            } else {
              settled.push(row);
            }
            continue;
          }
          if (row.route === true) {
            if (routeOutcome === null) {
              settled.push(row);
              continue;
            }
            const live = await routeOutcome({ card: row.card, row });
            if (live?.ok === true && live.settled !== true) unsettled.push(row);
            else settled.push(row);
            continue;
          }
          if (row.replan === true || row.checkpoint === true) {
            const probe = row.checkpoint === true ? checkpointOutcome : replanOutcome;
            if (probe === null) {
              settled.push(row);
              continue;
            }
            const live = await probe({ card: row.card, round: row.round, row });
            if (live?.ok === true && live.settled !== true && live.stale !== true) {
              unsettled.push(row);
            } else {
              if (row.checkpoint === true && live?.ok === true && live.settled === true) {
                applyCheckpointEpoch(row, live.decision);
              }
              settled.push(row);
            }
            continue;
          }
          if (questionOutcome === null) {
            settled.push(row);
            continue;
          }
          const live = await questionOutcome({ card: row.card, questionId: row.question_id, row });
          if (live?.ok === true && live.settled !== true) unsettled.push(row);
          else settled.push(row);
        }
        let completedSettled = 0;
        for (const card of settled) {
          const walked = completeCards(stateDir, [card.id], dispatchFenceOf(card));
          if (walked.ok === true && walked.updated > 0 && (walked.staleIds?.length ?? 0) === 0) {
            completedSettled += 1;
          }
        }
        if (unsettled.length > 0) {
          const failedIds = [];
          const retryAt = new Date(now() + QUESTION_RETRY_BACKOFF_MS).toISOString();
          for (const row of unsettled) {
            const retried = requeueCards(stateDir, [row.id], {
              ...dispatchFenceOf(row),
              maxAttempts: DIRECTOR_MAX_ATTEMPTS,
              error: "director turn did not settle the question",
              retryAt,
            });
            failedIds.push(...(retried.failedIds ?? []));
          }
          for (const row of unsettled) {
            if (!failedIds.includes(String(row.id))) continue;
            if (row.intake === true) {
              settleIntakeExhausted(opts, row, log);
              continue;
            }
            if (row.triage === true) {
              noteTriageFailed(row.card, "the director did not consume the required handoff");
              continue;
            }
            if (row.replan === true || row.checkpoint === true) {
              holdEvolutionNoPlan(row, "the director never settled the decision row");
              continue;
            }
            parkCard(
              row.card,
              row.route === true
                ? "the director never assigned this unowned card (routing-table gap)"
                : "the director never settled the question",
              BLOCKED_REASON.DECISION,
            );
          }
          log(
            `session: director did not settle ${unsettled
              .map((card) => card.card ?? card.request_id)
              .join(", ")} — ` +
              (failedIds.length > 0 ? "row failed after 2 attempts" : "retry scheduled"),
          );
        }
        answered += completedSettled;
        if (typeof onEntryIdle === "function") await onEntryIdle(entry);
        continue;
      }
      const failedIds = [];
      const retryAt = new Date(now() + QUESTION_RETRY_BACKOFF_MS).toISOString();
      for (const row of claimed.cards) {
        const retried = requeueCards(stateDir, [row.id], {
          ...dispatchFenceOf(row),
          maxAttempts: DIRECTOR_MAX_ATTEMPTS,
          error: outcome?.error ?? "question turn failed",
          retryAt,
        });
        failedIds.push(...(retried.failedIds ?? []));
      }
      for (const row of claimed.cards) {
        if (!failedIds.includes(String(row.id))) continue;
        if (row.intake === true) {
          settleIntakeExhausted(opts, row, log);
          continue;
        }
        if (row.triage === true) {
          noteTriageFailed(row.card, outcome?.error ?? "the director turn failed");
          continue;
        }
        if (row.replan === true || row.checkpoint === true) {
          holdEvolutionNoPlan(row, outcome?.error ?? "the director turn never ran");
          continue;
        }
        parkCard(
          row.card,
          row.route === true
            ? "the director turn failed while routing this unowned card"
            : "the director turn failed before settling the question",
          BLOCKED_REASON.DECISION,
        );
      }
      log(
        `session: question turn for ${dir} failed: ${outcome?.error ?? "unknown error"} — ` +
          (failedIds.length > 0 ? "row failed after 2 attempts" : "retry scheduled"),
      );
      if (/closed|exited|spawn error|timed out/.test(String(outcome?.error ?? "")) || outcome?.timedOut === true) {
        await closeEntry(entry, { dropSession: false });
      } else if (typeof onEntryIdle === "function") {
        await onEntryIdle(entry);
      }
    }
    return answered;
  }

  /** Route pending question rows only. */
  async function routeQuestionsNow() {
    const read = readCards(stateDir);
    if (read.error !== null) {
      log(`session: card queue unreadable: ${read.error}`);
      return 0;
    }
    const due = read.value.cards.filter((row) => {
      if (row.status !== QUEUE_STATUS.PENDING || !isQuestionRow(row)) return false;
      const retryAt = Date.parse(String(row.retry_at ?? ""));
      return Number.isNaN(retryAt) || retryAt <= now();
    });
    if (due.length === 0) return 0;
    return routeQuestions(due);
  }

  return {
    routeQuestions,
    routeQuestionsNow,
  };
}
