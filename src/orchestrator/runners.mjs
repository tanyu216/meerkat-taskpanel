#!/usr/bin/env node
/**
 * The loop's runners and process spawners.
 *
 * The runners take their side effects as dependencies, so a test can prove
 * "an empty scan spawns nothing" without a board.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HUMAN_KIND,
  INTAKE_ROUTE_TIMEOUT_MS,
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

import {
  BLOCKED_REASON,
  COMMENT_KIND,
  LANDING_TIER,
  LLM_MODEL_ACTOR_KINDS,
  ROLE_LANE,
} from "../foundation/board-vocabulary.mjs";
import {
  DISPATCH_REJECT_REASON,
  QUESTION_LANE_ROLE,
  QUEUE_KIND,
} from "../foundation/loop-state.mjs";
import { ERROR_CODE } from "../foundation/errors.mjs";
import { formatRejectRecordLine } from "../foundation/reject-record.mjs";
import { PROJECT_DIR_CODES } from "../foundation/project-dir.mjs";
import {
  buildHandoff,
  buildResidentEnvelope,
  buildReviewEnvelope,
  buildReviewHandoff,
  planClaimIdentity,
  planPatrol,
  planTick,
} from "../foundation/scheduling.mjs";
import {
  BOARD_CARD_ID,
  MECHANISM,
  partitionSlaAlerts,
  recordSlaAlerts,
} from "../foundation/sla-patrol.mjs";
import {
  loadRoles,
  roleVariant,
  selectRole,
  selectWorkerRole,
  skillLoadMode,
} from "../foundation/roles.mjs";
import { resolveRolePlatform } from "../foundation/role-platforms.mjs";
import { shouldHoldDeferral } from "./deferrals.mjs";
import { LANDING_HOLD_CODES } from "./landing-holds.mjs";
import { NOTIFY_KILL_GRACE_MS } from "./notify-exec.mjs";
import { workerKey } from "./worker-session.mjs";
import {
  createLogger,
  isProcessAlive,
} from "./runtime.mjs";

/** Rows about the board, not one card — a single-card re-read cannot decide them. */
const BOARD_LEVEL_ROWS = new Set(["leader_stalled", "inspector_liveness"]);

/**
 * One poll pass.
 *
 * `dispatch` is the side effect of a successful claim. In the resident model it
 * writes the card queue (the pool spawns the session); the legacy
 * direct wake still spawns an agent process. `admit` and `limit` are the claim
 * budget: a card beyond the pool's capacity is deferred **before** it is
 * claimed, so the board never shows a claim that has nowhere to run.
 *
 * @param {{
 *   agents: string[],
 *   registry: object,
 *   config: object,
 *   readCandidates: (agent: string, opts: {claimUnassigned: boolean}) => Promise<object[]>,
 *   claim: (identifier: string, agent: string, options?: {ifVersion?: number}) => Promise<{ok: boolean, error?: string}>,
 *   reassign?: (identifier: string, agent: string, options: {reason: string, ifVersion?: number}) => Promise<{ok: boolean, version?: number, error?: string}>,
 *   roleSet?: object|null, primaryKind?: string|null, kindOrder?: string|string[]|null, kindAvailable?: ((kind: string) => boolean)|null,
 *   spawnWorker: (action: object, card: object|undefined) => Promise<{ok: boolean, pid?: number, error?: string}>,
 *   dispatch?: (action: object, card: object|undefined) => Promise<{ok: boolean, pid?: number, error?: string}>,
 *   admit?: (action: object, card: object|undefined) => Promise<{ok: boolean, why?: string, code?: string, accounted?: boolean}>,
 *   release?: (identifier: string) => Promise<unknown>,
 *   recordDefer?: (identifier: string, failure: {code: string, reason: string, round: number}) => void,
 *   clearDeferral?: (identifier: string) => void,
 *   isLocalProject?: ((project: string) => boolean)|null,
 *   limit?: number,
 *   verb?: string,
 *   now: () => string,
 *   log: (line: string) => void,
 * }} deps
 */
export async function runPollTick(deps) {
  const {
    agents,
    registry,
    config,
    readCandidates,
    claim,
    spawnWorker,
    dispatch = spawnWorker,
    // Checked before admission and claim: a role no available kind carries must
    // not leave the card claimed on a platform that cannot start.
    authorize = null,
    admit = null,
    release = null,
    recordDefer = null,
    recordClaimRefusal = null,
    clearDeferral = null,
    moveBack = null,
    holdCard = null,
    limit = Number.POSITIVE_INFINITY,
    verb = "woke",
    // The claim identity for a card no scan agent owns. The pool lists an
    // unassigned card for every scanner, so taking the scan order's first name
    // would make Jobs the default worker by accident. Explicit, or the scan
    // agent as the documented fallback.
    defaultAgent = null,
    // The host's own project set. A candidate whose `project` is not in
    // `projects.json` is not this machine's work: it never reaches admission,
    // so it cannot produce a deferral, a Board comment or a `blocked` move.
    // `null` (the default) is fail-open, for an older caller or a pure test.
    isLocalProject = null,
    // The role layer, for the same reason the supervisor already loads it: the
    // card's **assignee** selects the executing role (ADR 0007/0015). Absent,
    // the assignee name is used as-is (an older caller or a pure test).
    roleSet = null,
    primaryKind = null,
    kindOrder = null,
    kindAvailable = null,
    // The formal re-route a Worker fallback needs before its claim. Absent ⇒
    // the fallback defers instead of claiming under the wrong identity.
    reassign = null,
    // ADR 0055 — optional post-admission batched LLM router (`(batch) => Promise<Map<id, routing>>`).
    routeBatch = null,
    now,
    log,
  } = deps;

  let spawned = 0;
  let claimed = 0;
  let conflicts = 0;
  let failed = 0;
  let deferred = 0;

  const candidates = [];
  const deferredPlans = new Set();
  // identifier → project, so the stale pool offering one card to every scanner
  // produces one summary line, not one per scan.
  const offHost = new Map();
  for (const agent of agents) {
    const found = await readCandidates(agent, { claimUnassigned: config.claimUnassigned === true });
    for (const candidate of found ?? []) {
      const project = typeof candidate?.project === "string" ? candidate.project.trim() : "";
      if (project !== "" && isLocalProject !== null && isLocalProject(project) === false) {
        offHost.set(String(candidate.identifier ?? ""), project);
        continue;
      }
      const plan = planClaimIdentity(candidate, {
        roleSet,
        primaryKind,
        kindOrder,
        kindAvailable,
        defaultAgent,
        scanAgent: agent,
      });
      if (plan.kind === "defer") {
        // One line per card per tick: the stale pool lists the same card for
        // every scanner, and one decision is not several.
        const identifier = String(candidate.identifier ?? "");
        if (!deferredPlans.has(identifier)) {
          deferredPlans.add(identifier);
          deferred += 1;
          log(`defer ${identifier} [${plan.code}] (${plan.why})`);
        }
        continue;
      }
      // The board scopes a candidate to the asking agent and puts no `agent`
      // field on the row; `reason` is the bucket. Only the public pool is
      // "unassigned", so a missing field must not turn an assigned card into a
      // default-agent claim — the board refuses that as `not_assignee`.
      const unassigned = candidate.reason === "unassigned";
      candidates.push({
        ...candidate,
        agent: plan.agent,
        ...(plan.reassign === undefined ? {} : { reassign: plan.reassign }),
        ...(unassigned ? { unassigned: true } : {}),
      });
    }
  }

  if (offHost.size > 0) {
    const listed = [...offHost].map(([identifier, project]) => `${identifier} (${project})`).join(", ");
    log(`skip ${offHost.size} candidate(s) not mapped on this host: ${listed}`);
  }

  const actions = planTick({ candidates, registry, config });
  const cardById = new Map();
  for (const candidate of candidates) cardById.set(String(candidate.identifier), candidate);

  /**
   * Park a card whose streak reached the hold bound.
   *
   * The ledger entry is the evidence; the board status is the hold. On success
   * the streak is cleared — if a human moves the card back, it starts a fresh,
   * still-bounded run instead of being held on the first failure.
   */
  const holdIfExhausted = async (identifier, entry) => {
    if (entry === null || entry === undefined) return;
    if (!shouldHoldDeferral(entry)) return;
    if (holdCard === null) return;
    const held = await holdCard(identifier, {
      code: entry.code ?? DISPATCH_REJECT_REASON.ADMISSION_FAILED,
      reason: entry.reason ?? "",
    });
    if (held?.ok === true) {
      clearDeferral?.(identifier);
      log(
        `hold ${identifier}: parked after ${entry.count} consecutive ${entry.code ?? DISPATCH_REJECT_REASON.ADMISSION_FAILED} failures`,
        { level: "warn" },
      );
    } else {
      // The hold write is part of the failure's terminal state: a refused move
      // must stay visible to the doctor instead of being a single log line.
      // The original code is kept on purpose — changing it to a hold code would
      // move the bound (DISPATCH_FAILED is 3) and delay the next retry.
      recordDefer?.(identifier, {
        code: entry.code ?? DISPATCH_REJECT_REASON.DISPATCH_FAILED,
        reason: `hold failed: ${held?.error ?? "unknown error"}`,
        round: Number(entry.round ?? 1),
        version: entry.version ?? null,
      });
      log(`hold ${identifier}: could not park the card (${held?.error ?? "unknown error"})`, {
        level: "error",
      });
    }
  };

  const claimAndDispatchOne = async ({ action, card, claimActorKind, routing = null }) => {
    const effectiveActorKind =
      typeof routing?.actorKind === "string" && routing.actorKind !== ""
        ? routing.actorKind
        : claimActorKind;

    // A Worker fallback is a **formal reassignment first**: the board decides
    // the claim from the route, so the route must name the executor before the
    // claim. Both writes are version-guarded; a concurrent edit defers instead
    // of silently reverting a human's change.
    let claimVersion;
    if (card?.reassign !== undefined) {
      if (reassign === null) {
        deferred += 1;
        log(`defer ${action.identifier} (Worker fallback needs the reassign dependency)`);
        if (release !== null) await release(action.identifier);
        return;
      }
      const moved = await reassign(action.identifier, card.reassign.to, {
        reason: card.reassign.reason,
        ifVersion: card.version,
      });
      if (moved?.ok !== true) {
        deferred += 1;
        const reason = `reassign to ${card.reassign.to} failed: ${moved?.error ?? "unknown error"}`;
        const entry = recordDefer?.(action.identifier, {
          code: DISPATCH_REJECT_REASON.REASSIGN_FAILED,
          reason,
          round: Number(card?.delivery_round ?? 1),
          version: card?.version ?? null,
        });
        await holdIfExhausted(action.identifier, entry);
        log(`defer ${action.identifier} (${reason})`, { level: "warn" });
        if (release !== null) await release(action.identifier);
        return;
      }
      claimVersion = moved.version;
    }

    // Atomic claim first: the board (not the supervisor) decides the winner.
    // Carry the dispatch-resolved target actorKind so `tasks.claimed_kind` and
    // the board's platform-lock gate match the actual executing platform (ADR 0052 / 0055).
    const claimOptions = {
      ifVersion: claimVersion,
      ...(effectiveActorKind === undefined ? {} : { actorKind: effectiveActorKind }),
    };
    const verdict = await claim(action.identifier, action.agent, claimOptions);
    if (!verdict?.ok) {
      if (verdict?.code === ERROR_CODE.PROJECT_NOT_ACTIVE) {
        // The project was paused or archived between `candidates` and `claim`:
        // skip cleanly without recording a claim conflict or deferral streak.
        log(`skip ${action.identifier} (project is not active) — not dispatching`);
        if (release !== null) await release(action.identifier);
        return;
      }
      conflicts += 1;
      // A lost CAS is competition, not a card the loop cannot advance: it gets
      // its own counter so it can never push the handoff streak toward a hold.
      recordClaimRefusal?.(action.identifier, {
        reason: verdict?.error ?? "conflict",
        round: Number(card?.delivery_round ?? 1),
        version: card?.version ?? null,
      });
      log(`claim refused ${action.identifier} (${verdict?.error ?? "conflict"}) — not dispatching`);
      // The registration must not outlive the claim it was made for: nothing
      // would ever move that card through this loop, so the watch would wait
      // forever for a terminal state.
      if (release !== null) await release(action.identifier);
      return;
    }
    claimed += 1;

    const routedCard = routing === null ? card : { ...(card ?? {}), routing };
    const outcome = await dispatch(action, routedCard);
    if (!outcome?.ok) {
      // Honest failure: a card we could not dispatch is not "running".
      failed += 1;
      // Give back what this pass reserved (brief watch, a workspace it created):
      // no subagent will use them.
      if (release !== null) await release(action.identifier);
      // Hand the claim back instead of leaving the card `in_progress` until the
      // board's 30-minute stale recovery. A dispatch failure must be visible and
      // retryable, not a silent lock held by a worker that never started.
      if (moveBack !== null) {
        const moved = await moveBack(
          action.identifier,
          action.agent,
          effectiveActorKind === undefined ? undefined : { actorKind: effectiveActorKind },
        );
        if (moved?.ok !== true) {
          const reason = moved?.error ?? "move back failed";
          // The claim is still on the board with no worker behind it: record it
          // and park the card instead of waiting for the stale recovery.
          recordDefer?.(action.identifier, {
            code: DISPATCH_REJECT_REASON.CLAIM_RELEASE_FAILED,
            reason,
            round: Number(card?.delivery_round ?? 1),
            // Post-claim: the claim itself bumped the board version, so keying
            // the streak on it would reset every pass.
            version: null,
          });
          const held = await holdCard?.(action.identifier, {
            code: DISPATCH_REJECT_REASON.CLAIM_RELEASE_FAILED,
            reason,
            blockedReason: BLOCKED_REASON.RESOURCE,
          });
          if (held?.ok !== true) {
            log(`release claim failed for ${action.identifier}: ${reason}`, { level: "error" });
          }
        }
      }
      // The ledger code stays `DISPATCH_FAILED` — it is the bound-driving
      // classification (parked at three). The branch's own reject code rides
      // the log line and the outcome, never the ledger.
      const entry = recordDefer?.(action.identifier, {
        code: DISPATCH_REJECT_REASON.DISPATCH_FAILED,
        reason: outcome?.error ?? "dispatch failed",
        round: Number(card?.delivery_round ?? 1),
        version: card?.version ?? null,
      });
      await holdIfExhausted(action.identifier, entry);
      log(
        `${verb} failed ${action.identifier}${outcome?.code ? ` [${outcome.code}]` : ""}: ${outcome?.error ?? "unknown error"}`,
        { level: "error" },
      );
      return;
    }
    spawned += 1;
    if (outcome.pid !== undefined && outcome.pid !== null) {
      registry.running[action.identifier] = { agent: action.agent, pid: outcome.pid, startedAt: now() };
    }
    log(
      `${verb} ${action.identifier} for ${action.agent} (${action.reason})` +
        `${outcome.pid ? ` pid ${outcome.pid}` : ""}` +
        `${outcome.queued === true ? " [queued]" : ""}${outcome.dryRun === true ? " [dry-run]" : ""}`,
    );
  };

  if (typeof routeBatch !== "function") {
    for (const action of actions) {
      if (action.type === "skip") {
        log(`skip ${action.identifier} (${action.why})`);
        continue;
      }
      if (claimed >= limit) {
        deferred += 1;
        log(`defer ${action.identifier} (claim budget exhausted)`);
        continue;
      }

      const card = cardById.get(action.identifier);
      let claimActorKind;
      if (authorize !== null) {
        const verdict = authorize(action, card);
        if (verdict?.ok === false) {
          deferred += 1;
          log(
            `defer ${action.identifier}${verdict.code ? ` [${verdict.code}]` : ""} (${verdict.why ?? "no platform carries the role"})`,
          );
          continue;
        }
        if (typeof verdict?.actorKind === "string" && verdict.actorKind !== "") {
          claimActorKind = verdict.actorKind;
        }
      }
      // The claim budget is checked **before** the claim: a card with no place to
      // run must stay `todo`, where the next turn can offer it again. Admission
      // registers the brief watch first; a terminal card is written once and
      // skipped, never claimed.
      const admitted = admit === null ? { ok: true } : await admit(action, card);
      if (admitted?.ok !== true) {
        deferred += 1;
        // Card-scoped failures are the ones that can loop forever. Budget and
        // concurrency backpressure are not counted (`accounted: false`).
        if (admitted?.accounted === true) {
          const entry = recordDefer?.(action.identifier, {
            code: admitted.code ?? DISPATCH_REJECT_REASON.ADMISSION_FAILED,
            reason: admitted.why ?? "not admitted",
            round: Number(card?.delivery_round ?? 1),
            version: card?.version ?? null,
          });
          await holdIfExhausted(action.identifier, entry);
        }
        log(`defer ${action.identifier} (${admitted?.why ?? "not admitted"})`);
        continue;
      }
      // Admission succeeded: whatever was wrong last pass is gone. A later
      // dispatch failure is a different, tracked gap.
      clearDeferral?.(action.identifier);
      await claimAndDispatchOne({ action, card, claimActorKind });
    }
  } else {
    // ADR 0055 Gate 2 + Gate 5: admit ready cards up to the remaining claim budget
    // first, batch-route the admitted set in one primary-agent turn, then claim
    // with the jointly resolved `actorKind` and dispatch.
    let cursor = 0;
    while (cursor < actions.length) {
      const batch = [];
      while (cursor < actions.length) {
        const action = actions[cursor];
        if (action.type === "skip") {
          log(`skip ${action.identifier} (${action.why})`);
          cursor += 1;
          continue;
        }
        if (claimed >= limit) {
          deferred += 1;
          log(`defer ${action.identifier} (claim budget exhausted)`);
          cursor += 1;
          continue;
        }
        if (claimed + batch.length >= limit) break;
        cursor += 1;

        const card = cardById.get(action.identifier);
        let claimActorKind;
        if (authorize !== null) {
          const verdict = authorize(action, card);
          if (verdict?.ok === false) {
            deferred += 1;
            log(
              `defer ${action.identifier}${verdict.code ? ` [${verdict.code}]` : ""} (${verdict.why ?? "no platform carries the role"})`,
            );
            continue;
          }
          if (typeof verdict?.actorKind === "string" && verdict.actorKind !== "") {
            claimActorKind = verdict.actorKind;
          }
        }
        const admitted = admit === null ? { ok: true } : await admit(action, card);
        if (admitted?.ok !== true) {
          deferred += 1;
          if (admitted?.accounted === true) {
            const entry = recordDefer?.(action.identifier, {
              code: admitted.code ?? DISPATCH_REJECT_REASON.ADMISSION_FAILED,
              reason: admitted.why ?? "not admitted",
              round: Number(card?.delivery_round ?? 1),
              version: card?.version ?? null,
            });
            await holdIfExhausted(action.identifier, entry);
          }
          log(`defer ${action.identifier} (${admitted?.why ?? "not admitted"})`);
          continue;
        }
        clearDeferral?.(action.identifier);
        batch.push({ action, card, claimActorKind });
      }
      if (batch.length === 0) break;
      const routedMap = await routeBatch(batch);
      for (const item of batch) {
        const routing =
          routedMap instanceof Map
            ? (routedMap.get(item.action.identifier) ?? null)
            : (routedMap?.[item.action.identifier] ?? null);
        await claimAndDispatchOne({ ...item, routing });
      }
    }
  }

  return { actions, spawned, claimed, conflicts, failed, deferred, skippedNonLocal: offHost.size };
}

/**
 * Enqueue one question-lane row per unanswered agent question.
 *
 * Poll calls this **before** its concurrency budget (a question is not a
 * subagent) and only when the resident pool advertises `question-lane`. It never
 * claims a card and never moves one: the director answers the question
 * and moves the card. The attempt bound counts dispatches, so a broken turn is
 * retried twice and then left to the human.
 *
 * @param {{
 *   questions?: object[],
 *   resolveDir: (project: string) => {ok: boolean, dir?: string, code?: string},
 *   enqueue: (row: object) => {ok: boolean, coalesced?: boolean, error?: string},
 *   dispatches?: (questionId: string) => number,
 *   maxAttempts?: number,
 *   log?: (line: string) => void,
 * }} deps
 */
export function runQuestionTick(deps) {
  const {
    questions = [],
    resolveDir,
    enqueue,
    dispatches = () => 0,
    maxAttempts = 2,
    log = () => {},
  } = deps;
  let enqueued = 0;
  let skipped = 0;
  for (const question of questions) {
    if (dispatches(question.question_id) >= maxAttempts) {
      log(`question ${question.ref}: attempt cap reached — left for the human`);
      skipped += 1;
      continue;
    }
    const resolved = resolveDir(question.project);
    if (resolved?.ok !== true) {
      log(`question ${question.ref}: ${resolved?.code ?? "no project directory"}`);
      skipped += 1;
      continue;
    }
    const queued = enqueue({
      id: `question:${question.ref}:${question.question_id}`,
      queue_kind: QUEUE_KIND.QUESTION,
      role: QUESTION_LANE_ROLE,
      card: question.ref,
      project: question.project,
      agent: question.agent,
      target_dir: resolved.dir,
      question_id: question.question_id,
      dispatch_key: question.question_id,
      question: question.body,
      asked_at: question.asked_at,
    });
    if (queued?.ok !== true) {
      log(`question ${question.ref}: ${queued?.error ?? "enqueue failed"}`, { level: "warn" });
      skipped += 1;
      continue;
    }
    if (queued.coalesced === true) skipped += 1;
    else enqueued += 1;
  }
  return { ok: true, enqueued, skipped };
}

/**
 * The resolve failure codes that mean no lane can start on this host: the map
 * was readable, and it either names no usable directory for the project or no
 * entry at all. The map's own read codes are not here — a damaged map fails
 * open, so a request it cannot resolve is left for a host that can.
 */
const UNROUTABLE_DIR_CODES = new Set([
  PROJECT_DIR_CODES.REQUIRED,
  PROJECT_DIR_CODES.NOT_ABSOLUTE,
  PROJECT_DIR_CODES.MISSING,
  PROJECT_DIR_CODES.NOT_A_DIRECTORY,
  PROJECT_DIR_CODES.UNMAPPED,
]);

/**
 * Enqueue one decision row per pending intake request.
 *
 * Poll calls this before its concurrency budget, like the question lane: a
 * request is a decision conversation, not a worker dispatch. A request that has
 * spent its turns is **settled**, not skipped — the tick's `adopt` dep runs the
 * recovery/refusal and records the terminal state, because an intake request has
 * no card for the human to find later.
 *
 * **Routing.** A request reaches the decision lane only on a host that can
 * resolve its project to a directory; that is the "corresponding supervisor"
 * rule the map already states (an entry is this host's work). A host that
 * cannot resolve it leaves the request for a peer — except after
 * `routeTimeoutMs`, when the request is settled `failed` through the
 * `failUnroutable` dep with the resolve code as the reason — the code, never the
 * resolver's message, because that message names a host-local path the board's
 * request row must not carry. Without that bound a request no supervisor can
 * route (or one whose registered directory is unusable) would stay `pending`
 * forever, and an intake request has no card for a human to discover it from. A
 * map that cannot be read is the one exception: it fails open, as the wake and
 * poll filters do.
 *
 * The row carries the description (`request_text`), the human who asked
 * (`requested_by`) and no card ref: the decision lane creates cards, and idempotency
 * lives on the request's own id.
 *
 * @param {{
 *   requests?: object[],
 *   resolveDir: (project: string) => {ok: boolean, dir?: string, code?: string},
 *   enqueue: (row: object) => {ok: boolean, coalesced?: boolean, error?: string},
 *   dispatches?: (dispatchKey: string) => number,
 *   adopt?: ((row: {request_id: string}) => void)|null,
 *   failUnroutable?: ((row: {request_id: string}, reason: string) => void)|null,
 *   now?: () => number,
 *   routeTimeoutMs?: number,
 *   agent?: string|null,
 *   maxAttempts?: number,
 *   log?: (line: string) => void,
 * }} deps
 */
export function runIntakeTick(deps) {
  const {
    requests = [],
    resolveDir,
    enqueue,
    dispatches = () => 0,
    adopt = null,
    failUnroutable = null,
    now = Date.now,
    routeTimeoutMs = INTAKE_ROUTE_TIMEOUT_MS,
    agent = null,
    maxAttempts = 2,
    log = () => {},
  } = deps;
  let enqueued = 0;
  let skipped = 0;
  let failed = 0;
  for (const request of requests) {
    const rowId = `intake:${request.id}`;
    if (dispatches(rowId) >= maxAttempts) {
      log(`intake ${request.id}: attempt cap reached — settling the request`);
      if (adopt !== null) adopt({ request_id: request.id });
      skipped += 1;
      continue;
    }
    const resolved = resolveDir(request.project);
    if (resolved?.ok !== true) {
      const code = resolved?.code ?? PROJECT_DIR_CODES.UNMAPPED;
      const created = Date.parse(String(request.created_at ?? ""));
      const age = Number.isFinite(created) ? now() - created : null;
      if (
        failUnroutable !== null &&
        UNROUTABLE_DIR_CODES.has(code) &&
        age !== null &&
        age >= routeTimeoutMs
      ) {
        // The code only: the resolver's message names a host-local path, and
        // the project map never leaves the host (projects-json.md).
        const reason =
          `no supervisor could route project ${request.project} within ` +
          `${Math.round(routeTimeoutMs / 60_000)} minutes (${code})`;
        log(`intake ${request.id}: unroutable after the routing window — settling failed`);
        failUnroutable({ request_id: request.id }, reason);
        failed += 1;
        continue;
      }
      log(`intake ${request.id}: ${code}`);
      skipped += 1;
      continue;
    }
    const queued = enqueue({
      id: rowId,
      queue_kind: QUEUE_KIND.QUESTION,
      role: "intake",
      card: null,
      intake: true,
      request_id: request.id,
      request_text: request.text,
      requested_by: request.requested_by ?? null,
      project: request.project,
      agent: agent ?? request.requested_by ?? null,
      target_dir: resolved.dir,
      question_id: rowId,
      dispatch_key: rowId,
    });
    if (queued?.ok !== true) {
      log(`intake ${request.id}: ${queued?.error ?? "enqueue failed"}`, { level: "warn" });
      skipped += 1;
      continue;
    }
    if (queued.coalesced === true) skipped += 1;
    else enqueued += 1;
  }
  return { ok: true, enqueued, skipped, failed };
}

/**
 * One patrol pass. Alerts are logged and notified; the LLM stays off unless
 * `config.patrolLlm` is explicitly on.
 *
 * @param {{
 *   tasks: object[],
 *   config: object,
 *   spawnPatrol: (alert: object) => Promise<{ok: boolean}>,
 *   notify: (alert: object) => void,
 *   now: () => string,
 *   log: (line: string) => void,
 * }} deps
 */
export async function runPatrolTick(deps) {
  const { tasks, config, spawnPatrol, notify, now, log } = deps;
  const alerts = planPatrol({ tasks, now: now() });

  let spawns = 0;
  for (const alert of alerts) {
    log(alert.type === "stale"
      ? `patrol: stale ${alert.identifier} (heartbeat ${Math.round(alert.ageMs / 60_000)}m old)`
      : `patrol: heartbeat-unreadable ${alert.identifier} (${alert.reason})`);
    notify(alert);
    if (config.patrolLlm === true && alert.type === "stale") {
      const outcome = await spawnPatrol(alert);
      if (outcome?.ok) spawns += 1;
    }
  }
  return { alerts, spawns };
}

/**
 * One SLA notification pass.
 *
 * The board computes the candidates (`GET /api/v1/sla`); this half owns the
 * order that must not move: drop already-notified keys → re-read the survivors
 * live (a card that just moved must not alert) → notify, *then* record.
 * Writing the ledger before the send would suppress an alert that was never
 * delivered. Nothing here writes a card or starts an LLM.
 *
 * The re-read is the board's own computation for one card (`taskctl sla get`),
 * so the rule that produced the alert and the rule that keeps it are the same
 * code — §9.6 asks for one decision rule, not a second restatement. The row is
 * matched by **`(card, row)`**, not `dedup_key`: a tier promotion during the
 * re-read keeps the row open and the next pass emits the new key.
 *
 * @param {{
 *   alerts: object[],
 *   ledger: object,
 *   recheck: (cardId: string) => Promise<{checked: boolean, alerts?: object[]}>,
 *   notify: (alert: object) => void,
 *   now: () => string,
 *   log: (line: string) => void,
 *   mechanism?: string,
 *   mechanismActor?: string|null,
 * }} deps
 */
export async function notifySlaAlerts(deps) {
  const { ledger, recheck, notify, now, log } = deps;
  const mechanism = deps.mechanism ?? MECHANISM;
  const mechanismActor = deps.mechanismActor ?? null;
  const stamp = now();
  // The board computed the rows; the *mechanism* that delivers them is this
  // loop. Stamp identity here so the ledger's `observed_by` and the peer's
  // view name the actual notifier, not the board.
  const alerts = (Array.isArray(deps.alerts) ? deps.alerts : []).map((alert) => ({
    ...alert,
    mechanism,
    mechanism_actor: mechanismActor,
  }));

  const { notify: fresh, suppressed } = partitionSlaAlerts(alerts, ledger);
  for (const alert of suppressed) {
    log(`patrol: sla ${alert.alert_id} (${alert.severity}) already notified — suppressed`);
  }

  const dropped = [];
  const survivors = [];
  for (const alert of fresh) {
    // A board-level row (`leader_stalled`, `inspector_liveness`) is not about
    // one card, so there is nothing a single-card read can decide — and asking
    // the provider for the sentinel would log a failure that is not one.
    // `leader_stalled` is anchored on a real card for display, but the row is
    // still board-level: re-reading that card cannot say whether the leader is
    // stalled. §9.6's second look is about *card* rows; these go straight
    // through, which is also what §9.3 requires when a re-check cannot run.
    if (alert.card_id === BOARD_CARD_ID || BOARD_LEVEL_ROWS.has(alert.sla_row)) {
      survivors.push(alert);
      continue;
    }
    const live = await recheck(alert.card_id);
    // A re-check that could not run must never be able to silence a real alert
    // (§9.3): an unverifiable card is notified, not dropped. Only a *successful*
    // read that no longer contains the row is grounds for a drop.
    if (live?.checked !== true || !Array.isArray(live.alerts)) {
      log(`patrol: re-check unavailable for ${alert.card_id} — notifying anyway`);
      survivors.push(alert);
      continue;
    }
    const stillOpen = live.alerts.some(
      (row) => row.card_id === alert.card_id && row.sla_row === alert.sla_row,
    );
    if (stillOpen) survivors.push(alert);
    else dropped.push({ card_id: alert.card_id, sla_row: alert.sla_row, reason: `recheck:${alert.sla_row}:not_open` });
  }
  for (const drop of dropped) {
    log(`patrol: dropped ${drop.card_id} ${drop.sla_row} (${drop.reason})`);
  }

  // Notify first, then record only what the transport accepted — and enrich the
  // emitted tuple from the ledger so `first_seen` / `last_seen` / `observed_by`
  // have exactly one source. An explicit `false` from `notify` means the alert
  // could not be delivered (no `--notify` command configured, or the command
  // failed); recording it would suppress it on every later pass, so the first
  // alert would be lost. Leave it out of the ledger and retry next pass.
  const delivered = [];
  const undelivered = [];
  for (const alert of survivors) {
    const entry = ledger?.seen?.[alert.dedup_key];
    const enriched = {
      ...alert,
      first_seen: entry?.first_seen ?? alert.first_seen ?? stamp,
      last_seen: stamp,
      observed_by: entry?.observed_by ?? [alert.mechanism],
    };
    const hint = alert.releasable ? ` [releasable: ${alert.releasable_basis}]` : "";
    const limitLabel = alert.threshold_min === null ? "no-limit" : `${alert.threshold_min}m`;
    log(
      `patrol: sla ${alert.alert_id} (${alert.severity}, ${alert.elapsed_working_min}m of ` +
        `${limitLabel}, ${alert.measure_start_kind})${hint}`,
    );
    if (notify(enriched) === false) undelivered.push(enriched);
    else delivered.push(enriched);
  }
  const nextLedger = recordSlaAlerts(ledger, delivered, stamp, suppressed);

  return {
    alerts: delivered,
    undelivered,
    suppressed,
    dropped,
    ledger: nextLedger,
    mechanism: MECHANISM,
    // `LLM turns` is reported by the caller; this pass never starts one.
    spawns: 0,
  };
}

/**
 * One workflow pass — the loop's write channel.
 *
 * `deps.plan` is the `workflow` object from `issue reconcile --workflow`; no
 * write happens before it arrives. Actions run independently, one failure never
 * stops the rest, and the review card is closed last, so a crash between the
 * original's move and the card's close is recovered on the next pass.
 *
 * @param {{
 *   plan?: {alerts?: object[], actions?: object[], changes?: object[], summary?: object},
 *   config?: object,
 *   dryRun?: boolean,
 *   createReview?: (action: object) => Promise<{ok: boolean, ref?: string, error?: string}>,
 *   createFixChild?: (action: object) => Promise<{ok: boolean, ref?: string, error?: string}>,
 *   linkFixChild?: (epicRef: string, childRef: string) => Promise<{ok: boolean, error?: string}>,
 *   move?: (ref: string, to: string) => Promise<{ok: boolean, error?: string}>,
 *   comment?: (ref: string, input: {kind: string, body: string}) => Promise<{ok: boolean, error?: string}>,
 *   setMeta?: (ref: string, meta: Record<string, string>) => Promise<{ok: boolean, error?: string}>,
 *   appendAcceptance?: (ref: string, items: string[]) => Promise<{ok: boolean, error?: string}>,
 *   notify?: (alert: object) => void,
 *   log: (line: string) => void,
 * }} deps
 */
export async function runWorkflowTick(deps) {
  const {
    plan = { alerts: [], actions: [], changes: [], summary: {} },
    config = {},
    dryRun = false,
    ledger = null,
    now = () => new Date().toISOString(),
    createReview = null,
    createFixChild = null,
    // Landing resolutions: a generic card create (the resolution card) and the
    // assign used by the assignee → Worker escalation. Both are unused by the
    // ordinary review path.
    createCard = null,
    assignCard = null,
    linkFixChild = null,
    // ADR 0027 — the evolution's two decisions. `detachChildren` removes the
    // finished increment's parent edges (idempotent: nothing to detach is not a
    // failure); `dispatchEvolution` writes the director's decision row for the
    // round. Both are board-side because they read the relation graph and the
    // loop's queue.
    detachChildren = null,
    dispatchEvolution = null,
    move = null,
    comment = null,
    setMeta = null,
    appendAcceptance = null,
    // Phase 6B — optional single-transaction review settlement callback
    // (`taskctl issue settle`). When present, non-held `auto_accept`,
    // `approve`, `record_verdict`, and `reject_task` settle atomically.
    settle = null,
    // TP-0125 — write a cross-process interrupt request for a review turn the
    // loop is about to orphan. Null keeps the old behaviour for a caller that
    // does not wire the state directory.
    requestInterrupt = null,
    // Landing runs before a card is moved to `done`: the lane branch is merged
    // in the project's integration worktree and the integration branch
    // (`merge_ref`) advances to it. `null` keeps the old (shared-tree)
    // behaviour for a caller that does not wire it.
    land = null,
    notify = () => {},
    log,
  } = deps;

  const baseLedger =
    ledger && typeof ledger === "object" && ledger.seen && typeof ledger.seen === "object"
      ? ledger
      : { version: 1, seen: {} };

  const disabled = {
    dryRun,
    actions: [],
    alerts: [],
    changes: [],
    executed: 0,
    failed: 0,
    skipped: 0,
    summary: { actions: 0, alerts: 0 },
    ledger: baseLedger,
  };
  if (config.workflow !== true) return disabled;

  const alerts = Array.isArray(plan.alerts) ? plan.alerts : [];
  const changes = Array.isArray(plan.changes) ? plan.changes : [];
  const actions = Array.isArray(plan.actions) ? plan.actions : [];

  // Workflow findings are notified once per state, not once per tick. The
  // ledger has the same shape the SLA pass uses; `partitionSlaAlerts` /
  // `recordSlaAlerts` read only `dedup_key`, so they are mechanism-agnostic.
  let workingLedger = baseLedger;
  const notifyBatch = (batch) => {
    const { notify: fresh, suppressed } = partitionSlaAlerts(
      batch.map((alert) => ({
        ...alert,
        dedup_key: alert.dedup_key ?? alert.dedupKey,
        mechanism: alert.mechanism ?? "workflow",
      })),
      workingLedger,
    );
    for (const alert of fresh) notify(alert);
    workingLedger = recordSlaAlerts(workingLedger, fresh, now(), suppressed);
  };

  for (const alert of alerts) {
    log(`workflow: ${describeWorkflowAlert(alert)}`);
  }
  // Standing-state notices (no reviewer configured, a capped pass) would
  // otherwise re-notify on every pass forever. They are logged; only findings
  // an operator can act on are notified.
  notifyBatch(alerts.filter((alert) => WORKFLOW_NOTIFY_TYPES.has(alert.type)));
  for (const change of changes) {
    log(`workflow: reconcile ${change.action} ${change.epic} (${change.reason})`);
  }

  let executed = 0;
  let failed = 0;
  let skipped = 0;
  let blocked = 0;

  const step = async (fn, name, ...args) => {
    if (typeof fn !== "function") throw new Error(`${name} is not wired`);
    const result = await fn(...args);
    if (result?.ok === false) {
      // The board's refusal keeps its code: the catch classifies on it. Without
      // this, every board refusal looked like an unclassified failure.
      const error = new Error(result.error ?? `${name} failed`);
      if (typeof result.code === "string") error.code = result.code;
      if (result.details !== undefined) error.details = result.details;
      if (result.hint !== undefined) error.hint = result.hint;
      throw error;
    }
    return result;
  };

  // A rejection's must-fix items become acceptance criteria, so the next
  // round's report template and the next review card both owe an answer. The
  // append is skipped when the plan already found every item in the baseline.
  const appendMustFix = async (action) => {
    const items = Array.isArray(action.must_fix) ? action.must_fix : [];
    if (items.length === 0) return;
    await step(appendAcceptance, "appendAcceptance", action.original_ref, items);
  };

  // The rejection marker: the round the card lands on and the applied rejection
  // count, written together so a crash cannot separate them. `review_rejects`
  // is the budget the breaker counts; `rework_round` stays the round marker.
  const rejectionMeta = (action) => {
    const meta = { rework_round: String(action.rework_round) };
    if (Number.isInteger(action.review_rejects)) {
      meta.review_rejects = String(action.review_rejects);
    }
    return meta;
  };

  // Closing the review card is the last write of every outcome. A cancel is a
  // **one-hop** move (`in_review → canceled`, TP-0125): the old `→ in_progress
  // → canceled` briefly returned the review card to the work cycle and would
  // have re-armed dispatch. `close_review` still ends `done`, because that is
  // the only non-cancel terminal an `in_review` card can reach.
  const closeReviewCard = async (action, note) => {
    // 0038 — the loop always closes the review card it dispatched. `human` is a
    // card mode, not a "leave the review open" flag.
    // The board carries the status; the fallback keeps an older plan safe.
    const status =
      action.review_status ?? (action.type === "cancel_review" ? STATUS_CANCELED : STATUS_IN_REVIEW);
    if (status === STATUS_DONE || status === STATUS_CANCELED) return;
    if (note !== null) await step(comment, "comment", action.review_ref, { kind: COMMENT_KIND.NOTE, body: note });
    if (status === STATUS_IN_REVIEW && action.type !== "cancel_review") {
      await step(move, "move", action.review_ref, STATUS_DONE);
      return;
    }
    await step(move, "move", action.review_ref, STATUS_CANCELED);
    // TP-0125 — the reviewer's turn may still be running. The board move is
    // authoritative; the marker is a request to the pool that owns the turn.
    // A marker-write failure must not fail the workflow action.
    if (action.type === "cancel_review" && requestInterrupt !== null) {
      try {
        requestInterrupt({
          taskId: null,
          card: action.review_ref,
          from: status,
          to: STATUS_CANCELED,
          reason: "cancel_review",
          requestedAt: now(),
        });
      } catch (err) {
        log(`workflow: could not write the interrupt request for ${action.review_ref}: ${err.message}`, {
          level: "warn",
        });
      }
    }
  };

  /**
   * The board refused an acceptance because the delivery report cannot close the
   * card. Re-trying the same move changes nothing — the report binds its round —
   * so the refusal is routed back to the worker as a new delivery round, using
   * the same two-hop reopen `reject_task` uses (its crash recovery then applies
   * unchanged), and the review card is closed.
   *
   * The `accepted_by` marker written before the refused move is left alone: the
   * round bump makes it a mark from an earlier round, which is exactly how the
   * planner's `held` rule already reads one.
   */
  const routeAcceptanceBlocked = async (action, err) => {
    const ref = action.original_ref ?? action.review_ref;
    const details = err.details ?? {};
    const items = [...(details.blocking ?? []), ...(details.unsupported ?? [])]
      .map((item) => {
        const status = typeof item?.status === "string" ? ` (${item.status})` : "";
        return `- ${item?.text ?? item?.key ?? "an acceptance item"}${status}`;
      })
      .join("\n");
    const body =
      `The board refused the acceptance: ${err.message}\n\n` +
      (items === "" ? "" : `Unanswered:\n${items}\n\n`) +
      "Work that already landed is not rolled back — this round is missing evidence. " +
      "Deliver a new round that answers these items.";
    await step(comment, "comment", ref, { kind: COMMENT_KIND.CHANGE, body });
    // `in_review → in_progress` bumps the delivery round (and so unfreezes the
    // baseline); the second hop releases the card to `todo`.
    await step(move, "move", ref, STATUS_IN_PROGRESS);
    await step(move, "move", ref, STATUS_TODO);
    if (action.type === "approve") {
      await closeReviewCard(
        action,
        `Loop closed this review card because the board refused the approval of ${ref}: ` +
          "its delivery report cannot close the card.",
      );
    }
  };

  /**
   * A content conflict is deterministic: the same two trees, the same hunks.
   * The approval is already earned, so the loop does not throw it away. It keeps
   * the card in `in_review`, records the conflict (the planner creates a
   * resolution card from it), and never bumps the round or closes the review.
   *
   * The marker is written first: once `landing_state=conflict` is on the card,
   * the planner's approve gate stops re-emitting the same landing, so a crash
   * after the write cannot loop the merge. The conflict hold is recorded by the
   * land adapter (it owns the registry and the target directory).
   */
  const recordLandingConflict = async (action, err) => {
    const ref = action.original_ref ?? action.review_ref;
    const details = err.details ?? {};
    const files = (Array.isArray(details.conflicts) ? details.conflicts : []).filter(
      (file) => typeof file === "string" && file !== "",
    );
    const meta = {
      landing_state: "conflict",
      landing_round: String(action.round ?? 1),
      landing_conflicts: JSON.stringify(files),
    };
    const copies = [
      ["landing_lane", details.branch],
      ["landing_project_dir", details.project_dir],
      ["landing_lane_path", details.path],
      ["landing_target_tip", details.target_tip],
      ["landing_base_sha", details.lane_tip],
    ];
    for (const [key, value] of copies) {
      if (typeof value === "string" && value !== "") meta[key] = value;
    }
    await step(setMeta, "setMeta", ref, meta);
    const list =
      files.length === 0
        ? "(git named no files — re-run the merge in the lane to see what it reports)"
        : files.map((file) => `- ${file}`).join("\n");
    const where =
      typeof details.branch === "string" && typeof details.project_dir === "string"
        ? `Landing \`${details.branch}\` into \`${details.project_dir}\``
        : "Landing the lane branch into the project's integration branch";
    await step(comment, "comment", ref, {
      kind: COMMENT_KIND.CHANGE,
      body:
        `${where} conflicted and the merge was aborted; nothing landed. The delivery's ` +
        "APPROVE is kept — the card stays in review.\n\n" +
        `Conflicting files:\n${list}\n\n` +
        "The loop is creating a resolution card that merges the integration branch into " +
        "this lane and resolves the conflicts. The resolution is reviewed as a delta; " +
        "only that APPROVE retries the landing.",
    });
  };

  /**
   * The landing marker for the acceptance write, or nothing.
   *
   * A card worked in a tree the loop did not create has no lane to merge, so
   * there is no commit to name — and writing an empty one would make "unknown"
   * look like "unlanded". Absence is the honest answer.
   */
  const landingMeta = (merged, clock) => {
    const sha = typeof merged?.sha === "string" ? merged.sha.trim() : "";
    return sha === "" ? {} : { landed_sha: sha, landed_at: clock() };
  };

  for (const action of actions) {
    if (dryRun) {
      log(`workflow: would ${describeWorkflowAction(action)}`);
      continue;
    }
    // The merge `land` performed for *this* action, if it performed one. Reset
    // per action so an earlier acceptance's commit cannot be attributed to this.
    let landed = null;
    try {
      switch (action.type) {
        case "create_review":
          await step(createReview, "create_review", action);
          break;

        // 0038 — the card's own `acceptance_mode` is `off`, so `taskd` may
        // complete it. The marker is written first so a crash between it and
        // the move is recoverable without a duplicate comment (`held`).
        case "auto_accept": {
          if (typeof action.accepted_by !== "string" || action.accepted_by === "") {
            throw new Error("auto_accept action is missing accepted_by");
          }
          // Land first: a card reaches `done` only after its merge commit is
          // on the project's integration branch (`merge_ref`). A failed merge
          // throws before any board write and is retried on the next tick.
          landed = typeof land === "function" ? await step(land, "land", action) : null;
          if (typeof settle === "function" && action.held !== true) {
            await step(settle, "settle", action.original_ref, {
              outcome: "auto_accept",
              meta: {
                accepted_by: action.accepted_by,
                accepted_round: String(action.round),
                auto_accepted: "1",
                ...landingMeta(landed, now),
              },
              body: `Auto-accepted after delivery round ${action.round}: this card does not require review.`,
            });
            break;
          }
          if (action.held !== true) {
            await step(setMeta, "setMeta", action.original_ref, {
              accepted_by: action.accepted_by,
              accepted_round: String(action.round),
              auto_accepted: "1",
              ...landingMeta(landed, now),
            });
            await step(comment, "comment", action.original_ref, {
              kind: COMMENT_KIND.NOTE,
              body: `Auto-accepted after delivery round ${action.round}: this card does not require review.`,
            });
          }
          await step(move, "move", action.original_ref, STATUS_DONE);
          break;
        }

        case "approve":
          if (typeof action.accepted_by !== "string" || action.accepted_by === "") {
            throw new Error("approve action is missing accepted_by");
          }
          // Land before the acceptance writes: `done` means the merge commit is
          // on the project's integration branch (`merge_ref`). A conflict leaves
          // the card in `in_review` with its verdict recorded and the lane
          // branch intact.
          landed = typeof land === "function" ? await step(land, "land", action) : null;
          if (typeof settle === "function" && action.held !== true) {
            const reviewAlreadyClosed =
              action.review_status === STATUS_DONE || action.review_status === STATUS_CANCELED;
            await step(settle, "settle", action.original_ref, {
              outcome: "approve",
              reviewRef: reviewAlreadyClosed ? undefined : action.review_ref,
              meta: {
                accepted_by: action.accepted_by,
                accepted_round: String(action.round),
                ...landingMeta(landed, now),
              },
              body: `Loop acceptance after review ${action.review_ref} (round ${action.round}): VERDICT: APPROVE.`,
              reviewNote: reviewAlreadyClosed
                ? undefined
                : `Loop auto-accepted this review card after applying VERDICT: APPROVE to ${action.original_ref}.`,
            });
            break;
          }
          // Marker first, note second (the same order as `auto_accept`): a crash
          // between them is recovered by `held` on the next pass — land/move/
          // close re-run and the note is not posted twice. The marker is the
          // acceptance of record; the note is informational, so losing it is
          // preferable to duplicating it.
          if (action.held !== true) {
            await step(setMeta, "setMeta", action.original_ref, {
              accepted_by: action.accepted_by,
              accepted_round: String(action.round),
              ...landingMeta(landed, now),
            });
            await step(comment, "comment", action.original_ref, {
              kind: COMMENT_KIND.NOTE,
              body: `Loop acceptance after review ${action.review_ref} (round ${action.round}): VERDICT: APPROVE.`,
            });
          }
          await step(move, "move", action.original_ref, STATUS_DONE);
          await closeReviewCard(
            action,
            `Loop auto-accepted this review card after applying VERDICT: APPROVE to ${action.original_ref}.`,
          );
          break;

        // Review is mode-independent; only the close differs. A `human` original
        // gets the round-scoped verdict recorded and its review card closed, but
        // is left in `in_review` for a person to close through the ordinary
        // acceptance gate. The marker makes a crash between the writes and the
        // close recoverable (`held`).
        case "record_verdict":
          if (typeof settle === "function" && action.held !== true) {
            const reviewAlreadyClosed =
              action.review_status === STATUS_DONE || action.review_status === STATUS_CANCELED;
            await step(settle, "settle", action.original_ref, {
              outcome: "record_verdict",
              reviewRef: reviewAlreadyClosed ? undefined : action.review_ref,
              meta: {
                review_verdict: "approve",
                review_verdict_round: String(action.round),
              },
              body:
                `Review ${action.review_ref} (round ${action.round}): VERDICT: APPROVE. ` +
                "This card's acceptance_mode is `human`, so the verdict is recorded " +
                "and the card stays in in_review for a person to close.",
              reviewNote: reviewAlreadyClosed
                ? undefined
                : `Loop closed this review card after recording VERDICT: APPROVE on ${action.original_ref}; ` +
                  "the original awaits a person's close.",
            });
            break;
          }
          if (action.held !== true) {
            // Marker first, note second (the same order as `auto_accept` and
            // `approve`): a crash between them is recovered by `held` and the
            // note is not posted twice.
            await step(setMeta, "setMeta", action.original_ref, {
              review_verdict: "approve",
              review_verdict_round: String(action.round),
            });
            await step(comment, "comment", action.original_ref, {
              kind: COMMENT_KIND.NOTE,
              body:
                `Review ${action.review_ref} (round ${action.round}): VERDICT: APPROVE. ` +
                "This card's acceptance_mode is `human`, so the verdict is recorded " +
                "and the card stays in in_review for a person to close.",
            });
          }
          await closeReviewCard(
            action,
            `Loop closed this review card after recording VERDICT: APPROVE on ${action.original_ref}; ` +
              "the original awaits a person's close.",
          );
          break;

        case "reject_task": {
          // The record line is the rework breaker's count source (TP-0597):
          // one composer, one shape, whatever the guard reads it back with.
          const body = `${formatRejectRecordLine({ reviewRef: action.review_ref, round: action.round })}\n\n${
            action.findings === "" ? "(the reviewer recorded no findings)" : action.findings
          }`;
          if (typeof settle === "function" && action.held !== true) {
            const reviewAlreadyClosed =
              action.review_status === STATUS_DONE || action.review_status === STATUS_CANCELED;
            await step(settle, "settle", action.original_ref, {
              outcome: "reject_task",
              reviewRef: reviewAlreadyClosed ? undefined : action.review_ref,
              meta: rejectionMeta(action),
              body,
              mustFix: Array.isArray(action.must_fix) ? action.must_fix : [],
              reviewNote: reviewAlreadyClosed
                ? undefined
                : `Loop closed this review card after moving ${action.original_ref} back to rework.`,
            });
            break;
          }
          // Marker first, note second: a refused move below is retried on the
          // next pass (`held`) without re-posting the same rejection.
          if (action.held !== true) {
            await step(setMeta, "setMeta", action.original_ref, rejectionMeta(action));
            await step(comment, "comment", action.original_ref, { kind: COMMENT_KIND.CHANGE, body });
          }
          await step(move, "move", action.original_ref, STATUS_IN_PROGRESS);
          // The round bump on the move above is what unlocks the baseline; the
          // items land before the card is released to `todo`, so the next
          // round's report template and the next review card both carry them.
          await appendMustFix(action);
          await step(move, "move", action.original_ref, STATUS_TODO);
          await closeReviewCard(
            action,
            `Loop closed this review card after moving ${action.original_ref} back to rework.`,
          );
          break;
        }

        case "reject_epic": {
          const body = `${formatRejectRecordLine({ reviewRef: action.review_ref, round: action.round })}\n\n${
            action.findings === "" ? "(the reviewer recorded no findings)" : action.findings
          }`;
          const created = await step(createFixChild, "create_fix_child", action);
          const childRef = created?.ref ?? created?.identifier ?? created?.task?.identifier ?? null;
          if (childRef === null) throw new Error("create_fix_child returned no ref");
          await step(linkFixChild, "link_fix_child", action.original_ref, childRef);
          // Marker first, note second (see `reject_task`): `held` retries the
          // reopen without re-posting the rejection.
          if (action.held !== true) {
            await step(setMeta, "setMeta", action.original_ref, rejectionMeta(action));
            await step(comment, "comment", action.original_ref, { kind: COMMENT_KIND.CHANGE, body });
          }
          await step(move, "move", action.original_ref, STATUS_IN_PROGRESS);
          // The fix child is `acceptance_mode=off` and is never reviewed, so the
          // epic's own baseline is what the next review card copies.
          await appendMustFix(action);
          await closeReviewCard(
            action,
            `Loop closed this review card after reopening ${action.original_ref} with fix child ${childRef}.`,
          );
          break;
        }

        case "reject_task_finish":
          await appendMustFix(action);
          await step(move, "move", action.original_ref, STATUS_TODO);
          await closeReviewCard(action, `Loop closed this review card after completing the rework move.`);
          break;

        // ADR 0027 §6.2 — a rejected evolution is **replanned**, not reworked.
        //
        // The order is the crash-safe one, and each step is idempotent on its
        // own: detach the finished increment (nothing to detach is fine), write
        // the round marker + digest, post the rejection, two-hop the card (the
        // move that bumps the round), enqueue the director's decision row, and
        // close the review card **last**. No placeholder card is created: the
        // director plans the increment and the evolution phase re-enqueues a
        // lost row, so a crash between the hops recovers without a duplicate.
        //
        // `held` means the writes before the hops already landed (the planner
        // read `meta.rework_round === reworkRound`): replay only the moves and
        // the close. The decision row is not re-sent on a replay — a late
        // director must not see the same round twice — and the phase enqueues it
        // if the crash landed before the enqueue.
        case "replan_evolution": {
          const ref = action.original_ref;
          const reworkRound = Number(action.rework_round);
          const digest = action.digest ?? {};
          const mustFix = Array.isArray(action.must_fix) ? action.must_fix : [];
          const body = [
            formatRejectRecordLine({ reviewRef: action.review_ref, round: action.round }),
            "",
            action.findings === "" ? "(the reviewer recorded no findings)" : action.findings,
            "",
            `The current increment is detached; round ${reworkRound} is planned from the round digest.`,
            ...(mustFix.length === 0
              ? []
              : ["", "Must fix next round:", ...mustFix.map((item) => `- ${item}`)]),
            "",
            `Round digest: ${digest.met ?? 0} met, ${digest.partial ?? 0} partial, ` +
              `${digest.not_met ?? 0} not met; plan ${digest.plan_hash ?? UNKNOWN_VALUE}.`,
          ].join("\n");
          if (action.held !== true) {
            await step(detachChildren, "detach_children", action);
            await step(setMeta, "setMeta", ref, {
              rework_round: String(reworkRound),
              round_digest: JSON.stringify(digest),
            });
            await step(comment, "comment", ref, { kind: COMMENT_KIND.CHANGE, body });
          }
          await step(move, "move", ref, STATUS_IN_PROGRESS);
          await step(move, "move", ref, STATUS_TODO);
          if (action.held !== true) {
            await step(dispatchEvolution, "dispatch_evolution", action);
          }
          await closeReviewCard(
            action,
            `Loop closed this review card after sending ${ref} to the round ${reworkRound} ` +
              `${action.decision === "checkpoint" ? "checkpoint" : "replan"}.`,
          );
          break;
        }

        // The evolution phase's row for a round with no plan yet: a replan (or
        // a checkpoint when the slice is spent). The row is a decision row, not
        // a handoff; its settlement is `readReplanOutcome`/`readCheckpointOutcome`.
        case "dispatch_evolution_plan":
          await step(dispatchEvolution, "dispatch_evolution", action);
          break;

        case "reopen_review": {
          // The marker is written before the two-hop move: a crash between the
          // hops leaves an `in_progress` review card the next pass finishes.
          const retry = Math.max(1, Number(action.retry ?? 1));
          // The planner composes the body: it holds the coverage detail (which
          // acceptance item, which missing anchor) the reviewer needs to stop
          // guessing. The note lands in the review card's exported brief too.
          await step(comment, "comment", action.review_ref, {
            kind: COMMENT_KIND.NOTE,
            body:
              typeof action.note === "string" && action.note !== ""
                ? action.note
                : `Verdict could not be applied (${action.reason}); ` +
                  `re-dispatching for review attempt ${retry}.`,
          });
          await step(setMeta, "setMeta", action.review_ref, {
            review_retry: String(retry),
            review_reopen_at: now(),
          });
          if ((action.review_status ?? STATUS_IN_REVIEW) === STATUS_IN_REVIEW) {
            await step(move, "move", action.review_ref, STATUS_IN_PROGRESS);
          }
          await step(move, "move", action.review_ref, STATUS_TODO);
          break;
        }

        // The planner saw a recorded conflict and created the resolution card.
        // The pointer and the state are written together; the card's own meta
        // already carries the brief, so a crash here is recoverable next tick.
        case "create_resolution": {
          const created = await step(createCard, "create_resolution", action);
          const resolutionRef =
            created?.ref ?? created?.identifier ?? created?.task?.identifier ?? null;
          if (resolutionRef === null) throw new Error("create_resolution returned no ref");
          await step(setMeta, "setMeta", action.original_ref, {
            landing_state: "resolving",
            landing_resolution_ref: resolutionRef,
            landing_resolution_tier: action.tier ?? LANDING_TIER.ASSIGNEE,
            landing_resolution_round: String(action.round ?? 1),
          });
          break;
        }

        // The delta review approved the resolution. Record it, close both helper
        // cards, and let the next pass re-emit the original's approve; the
        // original itself never moved.
        case "landing_resolved": {
          await step(setMeta, "setMeta", action.original_ref, {
            landing_state: "resolved",
            landing_delta_verdict: "approve",
            landing_delta_review: action.review_ref ?? "",
          });
          const resolutionTerminal =
            action.resolution_status === STATUS_DONE || action.resolution_status === STATUS_CANCELED;
          if (
            typeof action.resolution_ref === "string" &&
            action.resolution_ref !== "" &&
            !resolutionTerminal
          ) {
            await step(comment, "comment", action.resolution_ref, {
              kind: COMMENT_KIND.NOTE,
              body:
                `Delta review ${action.review_ref} approved this resolution; the original's ` +
                "landing retries.",
            });
            await step(move, "move", action.resolution_ref, STATUS_DONE);
          }
          await closeReviewCard(
            action,
            `Loop closed this delta review after approving the landing resolution of ${action.original_ref}.`,
          );
          break;
        }

        // The delta review rejected the resolution; only the resolution card
        // reworks. The original's round, verdict and review card never move.
        case "landing_resolution_rework": {
          await step(setMeta, "setMeta", action.resolution_ref, {
            rework_round: String(Number(action.resolution_round ?? 1) + 1),
            landing_resolution_rejects: String(action.rejects ?? 1),
          });
          await step(comment, "comment", action.resolution_ref, {
            kind: COMMENT_KIND.CHANGE,
            body:
              `Delta review ${action.review_ref} rejected this resolution.\n\n` +
              (typeof action.findings === "string" && action.findings !== ""
                ? action.findings
                : "(the reviewer recorded no findings)"),
          });
          await step(move, "move", action.resolution_ref, STATUS_IN_PROGRESS);
          await step(move, "move", action.resolution_ref, STATUS_TODO);
          await closeReviewCard(
            action,
            `Loop closed this delta review after reopening the resolution for ${action.original_ref}.`,
          );
          break;
        }

        // The assignee tier spent its bound: one more rework in the Worker role.
        // Assigning by role is the board operation that exists; the Worker's
        // ordinary claim is the fallback that keeps the conflict out of a
        // human's queue until the second bound is spent.
        case "landing_resolution_escalate": {
          await step(setMeta, "setMeta", action.resolution_ref, {
            rework_round: String(Number(action.resolution_round ?? 1) + 1),
            landing_resolution_rejects: "0",
            landing_resolution_tier: LANDING_TIER.WORKER,
          });
          await step(assignCard, "assign", action.resolution_ref, action.assignee ?? ROLE_LANE.WORKER);
          await step(comment, "comment", action.resolution_ref, {
            kind: COMMENT_KIND.CHANGE,
            body:
              `Delta review ${action.review_ref} rejected this resolution; the assignee's ` +
              "rework bound is spent. The card is reassigned to the Worker role.\n\n" +
              (typeof action.findings === "string" && action.findings !== ""
                ? action.findings
                : "(the reviewer recorded no findings)"),
          });
          await step(move, "move", action.resolution_ref, STATUS_IN_PROGRESS);
          await step(move, "move", action.resolution_ref, STATUS_TODO);
          await closeReviewCard(
            action,
            `Loop closed this delta review after escalating the resolution of ` +
              `${action.original_ref} to the Worker role.`,
          );
          break;
        }

        case "hold_card": {
          // The board decided; the loop parks the card. Meta first (the hold
          // epoch and the crash marker), then the question, then the move, then
          // the review close — the same recoverable order as `reject_task`.
          // `held:true` is a crash recovery: only the move is retried.
          if (action.held !== true) {
            // Stamp the marker at execution time, after the reject's move to
            // `todo`. The planner's clock can predate that move, and a crash
            // between this write and the move would then read as a human
            // release on the next tick — losing the hold and the bound.
            const marker = { ...(action.marker ?? {}), loop_hold_at: now() };
            await step(setMeta, "setMeta", action.original_ref, marker);
            await step(comment, "comment", action.original_ref, {
              kind: COMMENT_KIND.QUESTION,
              body:
                action.question ??
                `The loop parked ${action.original_ref} after repeated rounds (${action.code ?? "loop breaker"}).`,
            });
          }
          await step(move, "move", action.original_ref, STATUS_BLOCKED, {
            blockedReason: action.blocked_reason ?? BLOCKED_REASON.DECISION,
          });
          // A landing-resolution hold disposes of the helper card too: leaving
          // it in `in_review` would show a card no one can act on beside the
          // original the human now owns.
          if (typeof action.resolution_ref === "string" && action.resolution_ref !== "") {
            await step(comment, "comment", action.resolution_ref, {
              kind: COMMENT_KIND.NOTE,
              body:
                `Loop canceled this resolution card; ${action.original_ref} is parked for a ` +
                "human, who resolves the conflict in the lane.",
            });
            await step(move, "move", action.resolution_ref, STATUS_CANCELED);
          }
          if (
            action.close_review === true &&
            typeof action.review_ref === "string" &&
            action.review_ref !== ""
          ) {
            await closeReviewCard(
              { ...action, review_status: action.review_status ?? STATUS_IN_REVIEW },
              `Loop closed this review card because ${action.original_ref} was parked ` +
                `(${action.code ?? "loop breaker"}).`,
            );
          }
          break;
        }

        case "close_review":
          await closeReviewCard(action, `Loop closed this review card (${action.reason}).`);
          break;

        case "cancel_review":
          await closeReviewCard(action, `Loop canceled this review card: ${action.reason}.`);
          break;

        default:
          throw new Error(`unknown workflow action '${action.type}'`);
      }
      executed += 1;
    } catch (err) {
      const ref = action.original_ref ?? action.review_ref;
      // 0032 — a plan that outlived the report it was built on is a *skipped*
      // action, not an implementation failure: the next tick re-plans it. Keep
      // it out of `failed` (and out of the notification set) so a broken
      // delivery does not page every period.
      // An acceptance the board refuses is neither transient nor a plan race:
      // re-planning produces the same action, because the delivery report binds
      // its round. It is routed back as a new round (see the function above).
      if (
        err.code === ERROR_CODE.ACCEPTANCE_INCOMPLETE &&
        (action.type === "approve" || action.type === "auto_accept")
      ) {
        const key = `acceptance_blocked|${action.type}|${ref}|r${action.round}`;
        try {
          await routeAcceptanceBlocked(action, err);
        } catch (routeErr) {
          failed += 1;
          log(
            `workflow: ${action.type} blocked for ${ref} (${err.message}), and the reopen failed ` +
              `(${routeErr.message}) — the next pass retries`,
            { level: "error" },
          );
          notifyBatch([
            { type: "acceptance_blocked", action: action.type, ref, round: action.round,
              error: err.message, route_error: routeErr.message, dedupKey: key },
          ]);
          continue;
        }
        blocked += 1;
        log(
          `workflow: ${action.type} refused for ${ref} (${err.message}) — reopened for a new delivery round`,
          { level: "warn" },
        );
        notifyBatch([
          { type: "acceptance_blocked", action: action.type, ref, round: action.round,
            error: err.message, dedupKey: key },
        ]);
        continue;
      }
      // A content conflict at landing is deterministic: the same two trees, the
      // same hunks, forever. Retrying it is the livelock this route removes; the
      // lane is the only side that can resolve it.
      if (
        err.code === "WORKSPACE_MERGE_CONFLICT" &&
        (action.type === "approve" || action.type === "auto_accept")
      ) {
        const key = `landing_conflict|${action.type}|${ref}|r${action.round}`;
        const conflicts = Array.isArray(err.details?.conflicts) ? err.details.conflicts : [];
        const alert = {
          type: "landing_conflict",
          action: action.type,
          ref,
          round: action.round,
          branch: err.details?.branch ?? null,
          conflicts,
          error: err.message,
          dedupKey: key,
        };
        try {
          await recordLandingConflict(action, err);
        } catch (routeErr) {
          failed += 1;
          log(
            `workflow: ${action.type} landing conflicted for ${ref} (${err.message}), and the ` +
              `conflict state could not be recorded (${routeErr.message}) — the next pass retries`,
            { level: "error" },
          );
          notifyBatch([{ ...alert, route_error: routeErr.message }]);
          continue;
        }
        blocked += 1;
        log(
          `workflow: ${action.type} landing conflicted for ${ref} (${err.message}) — the ` +
            "verdict is kept; a resolution card will follow",
          { level: "warn" },
        );
        notifyBatch([alert]);
        continue;
      }
      // A dirty target checkout is environmental: it is not the lane's fault
      // and can clear by itself, so the card stays `in_review` and the retry
      // continues. Past the hold threshold that retry is no longer a silent
      // per-tick failure — it is a counted, console-visible hold. The land
      // adapter recorded the entry and reports `held`; the runner only reports
      // it once per (card, round, action) and stops counting it as failed.
      if (
        LANDING_HOLD_CODES.includes(err.code) &&
        (action.type === "approve" || action.type === "auto_accept") &&
        err.details?.held === true
      ) {
        const key = `landing_blocked|${action.type}|${ref}|r${action.round}`;
        const dirty = Array.isArray(err.details?.dirty) ? err.details.dirty : [];
        const projectDir = err.details?.project_dir ?? null;
        const count = Number(err.details?.count ?? 0);
        blocked += 1;
        log(
          `workflow: ${action.type} for ${ref} is landing-blocked (${err.code}) after ` +
            `${count} attempt(s) — ${projectDir ?? "the target checkout"} is dirty: ` +
            `${dirty.length === 0 ? "(git named no files)" : dirty.join(", ")}; ` +
            "clean it and the next tick lands",
          { level: "warn" },
        );
        notifyBatch([
          {
            type: "landing_blocked",
            action: action.type,
            ref,
            round: action.round,
            code: err.code,
            project_dir: projectDir,
            dirty,
            count,
            error: err.message,
            dedupKey: key,
          },
        ]);
        continue;
      }
      if (EXPECTED_ACCEPTANCE_SKIP_CODES.has(err.code)) {
        skipped += 1;
        log(`workflow: ${action.type} skipped for ${ref} (${err.code}: ${err.message})`);
        continue;
      }
      failed += 1;
      log(
        `workflow: ${action.type} failed for ${ref} ` +
          `(${err.message}) — leaving the review card for the next pass`,
        { level: "error" },
      );
      // A refusal that repeats every pass is a standing alarm, not a one-off:
      // `ACCEPTANCE_FORBIDDEN`/`CHILDREN_OPEN` mean this deployment's copy of
      // the policy (or the board's state) disagrees with the plan, and the loop
      // deliberately leaves the review card in place rather than forcing it.
      const baseKey = `workflow_action_failed|${action.type}|${ref}|${err.message}`;
      const batch = [
        {
          type: "workflow_action_failed",
          action: action.type,
          ref,
          error: err.message,
          dedupKey: baseKey,
        },
      ];
      // The first refusal notifies once. A refusal that outlives the window is
      // a standing alarm, so it is re-sent once per bucket: the ledger supplies
      // the original `first_seen`, and a bucket is a *new key*, which is the
      // same rule the SLA channel uses for a tier promotion.
      const firstSeen = workingLedger?.seen?.[baseKey]?.first_seen;
      const firstSeenAt = typeof firstSeen === "string" ? Date.parse(firstSeen) : Number.NaN;
      const nowAt = Date.parse(now());
      if (Number.isFinite(firstSeenAt) && Number.isFinite(nowAt)) {
        const ageMs = nowAt - firstSeenAt;
        if (ageMs >= WORKFLOW_ACTION_ESCALATE_MS) {
          batch.push({
            type: "workflow_action_failed_escalated",
            action: action.type,
            ref,
            error: err.message,
            first_seen: firstSeen,
            age_ms: ageMs,
            dedupKey:
              `workflow_action_failed_escalated|${action.type}|${ref}` +
              `|b${Math.floor(ageMs / WORKFLOW_ACTION_ESCALATE_MS)}`,
          });
        }
      }
      notifyBatch(batch);
    }
  }

  return {
    dryRun,
    actions,
    alerts,
    changes,
    executed,
    failed,
    skipped,
    blocked,
    summary: { ...(plan.summary ?? {}), executed, failed, skipped, blocked },
    ledger: workingLedger,
  };
}

/**
 * Codes a plan can hit when the board's state moved under it. They are
 * re-planned on the next tick, so they are logged and counted as `skipped`, not
 * as failed actions.
 */
const EXPECTED_ACCEPTANCE_SKIP_CODES = new Set([
  ERROR_CODE.ACCEPTANCE_INCOMPLETE,
  ERROR_CODE.ACCEPTANCE_UNVERIFIED,
  ERROR_CODE.ROLLUP_REQUIRED,
  ERROR_CODE.ROLLUP_STALE,
  ERROR_CODE.REVIEW_PENDING,
]);

/**
 * Alerts worth a notification. The rest are log-only standing state
 * (`dispatch_skipped`, `dispatch_capped`, `review_awaiting_human_acceptance`):
 * a tick cannot resolve them, so notifying would repeat every period.
 * A state-based alert may still notify once when the ledger keys it to the
 * state rather than the clock (`actions_capped`).
 */
/** A standing workflow-action failure re-notifies once per this bucket. */
const WORKFLOW_ACTION_ESCALATE_MS = 24 * 60 * 60 * 1000;

const WORKFLOW_NOTIFY_TYPES = new Set([
  "reconcile",
  "self_review_not_independent",
  "review_done_but_original_open",
  "verdict_unreadable",
  "verdict_conflict",
  "review_aging",
  "review_retries_exhausted",
  "original_unseen",
  "original_unexpected_status",
  "review_stale_round",
  "actions_capped",
  // A `todo` card no scan can claim: notify once per card state, not per tick.
  "unowned_todo",
  // Raised by the failed-action catch itself (which calls `notifyBatch` directly
  // rather than through this filter), so it is listed for consistency: a later
  // refactor that routes every alert through the filter must not drop it.
  "workflow_action_failed_escalated",
  // Same reason: the refused-acceptance route notifies directly.
  "acceptance_blocked",
  // Same reason: the landing-conflict route notifies directly.
  "landing_conflict",
  // Same reason: a held dirty landing notifies directly from the failed-action
  // catch once the retry becomes a hold.
  "landing_blocked",
  // The resolution ladder's dead ends: a missing reviewer, a reviewer that is
  // also the resolver, a resolution card that vanished. Each needs a human or
  // an operator config change, so each is notified once per state.
  "landing_review_unconfigured",
  "landing_review_not_independent",
  "landing_resolution_missing",
]);

function describeWorkflowAlert(alert) {
  const detail = alert.original ?? alert.epic ?? "";
  return `alert ${alert.type}${alert.reason === undefined ? "" : ` (${alert.reason})`}${detail === "" ? "" : ` ${detail}`}`;
}

function describeWorkflowAction(action) {
  switch (action.type) {
    case "create_review":
      return `create review ${action.idem} for ${action.original_ref}`;
    case "create_resolution":
      return `create resolution ${action.idem} for ${action.original_ref} (${action.tier})`;
    case "landing_resolved":
      return `apply the resolution APPROVE to ${action.original_ref} (round ${action.round})`;
    case "landing_resolution_rework":
      return `rework the resolution of ${action.original_ref} (reject ${action.rejects})`;
    case "landing_resolution_escalate":
      return `escalate the resolution of ${action.original_ref} to ${action.assignee}`;
    case "auto_accept":
      return `auto-accept ${action.original_ref} (round ${action.round})`;
    case "approve":
      return `approve ${action.original_ref} (round ${action.round}) and close ${action.review_ref}`;
    case "record_verdict":
      return `record the APPROVE on ${action.original_ref} (round ${action.round}) and close ${action.review_ref}`;
    case "reject_task":
    case "reject_epic":
      return `${action.type} ${action.original_ref} (round ${action.round})`;
    case "reject_task_finish":
      return `finish the rework move for ${action.original_ref}`;
    case "replan_evolution":
      return `replan ${action.original_ref} (round ${action.round} → ${action.rework_round}, ` +
        `${action.decision ?? "replan"}${action.held === true ? ", replay" : ""})`;
    case "dispatch_evolution_plan":
      return `dispatch the ${action.decision ?? "replan"} row for ${action.original_ref} (round ${action.round})`;
    case "reopen_review":
      return `reopen review ${action.review_ref} for attempt ${action.retry} (${action.reason})`;
    case "close_review":
    case "cancel_review":
      return `${action.type} ${action.review_ref} (${action.reason})`;
    default:
      return action.type;
  }
}

/**
 * The handoff a claim produces — reviewer or worker. Shared by the resident
 * card queue and the legacy direct wake, so both routes say the same thing.
 *
 * @param {object} opts
 * @param {object} config
 * @param {{identifier: string, agent: string}} action
 * @param {object|undefined} card the candidate projection
 * @param {{projectDir?: string|null}} [context]
 * @returns {{isReview: boolean, role: "worker"|"reviewer", agentRole: string|null, roleWarnings: string[], handoff: string}}
 */
export function resolveRoleTarget(opts, config, action, card, routingOverride = null) {
  // The card data states the lane a review needs; the assignee selects the role
  // within it. A review card whose assignee names no installed reviewer-lane
  // role is not dispatched (the caller reports it); it is never swapped to a
  // different role. `config` is still accepted for the supervisor's dispatch
  // path until the reviewer configuration layer is removed.
  void config;
  const review = typeof card?.review_of === "string" && card.review_of !== "";

  // The role layer is optional. `opts.roles` is the injected/preloaded form the
  // tests use; production scans the installed role skills each dispatch (the
  // files are small, and a role edit must not need a pool restart). A malformed
  // role degrades to no role, never an exception.
  const primaryKind = typeof opts.actorKind === "string" && opts.actorKind !== "" ? opts.actorKind : "claude";
  const roleSet = opts.roles ?? loadRoles({
    home: typeof opts.home === "string" ? opts.home : null,
    primaryKind,
    kindOrder: opts.kindOrder,
    explicitDir: opts.rolesDir ?? null,
  });
  const role = review
    ? selectRole(roleSet, action.agent, "reviewer")
    : (selectRole(roleSet, action.agent, ROLE_LANE.WORKER) ?? selectWorkerRole(roleSet));

  // Installation location is the routing. The chosen kind can fall back to
  // another kind that also carries this role, and it can be `null` — then the
  // caller must not claim or dispatch (the skill would not be there).
  const platform = role === null
    ? { effective: primaryKind, fallback: null }
    : resolveRolePlatform(role, {
        primaryKind,
        order: opts.kindOrder,
        available: opts.kindAvailable ?? null,
      });
  // Defence in depth (ADR 0015): a work card's route selects the role, so the
  // dispatch may only run as the role its assignee names. `card.reassign.to` is
  // the deliberate Worker fallback the poll planned and landed *before* the
  // claim; anything else is a mismatch the caller must report, not spawn.
  // Unassigned, human and review cards keep their pre-0015 behaviour.
  const mismatch = assignmentMismatch(card, review, role, roleSet);
  if (mismatch !== null) {
    return {
      isReview: review,
      executorReady: false,
      roleSet,
      role,
      primaryKind,
      actorKind: null,
      platformFallback: null,
      files: role === null ? null : roleVariant(role, platform.effective),
      assignmentMismatch: mismatch,
      requestedModel: null,
      routingRuleId: null,
      routingReason: null,
    };
  }

  // ADR 0055 — joint (actor_kind, requested_model) dispatch: honor the routing
  // decision's chosen platform iff it is feasible for this role, available on
  // this host, and compatible with a concrete `card.assignee_kind` lock.
  // When `routedKind` is infeasible, fall back to `platform.effective` and clear
  // `requestedModel` / `routingRuleId` so a foreign model id never leaks into
  // the fallback platform's CLI.
  const rawAssigneeKind =
    typeof card?.assignee_kind === "string" && card.assignee_kind.trim() !== ""
      ? card.assignee_kind.trim()
      : typeof card?.assignee?.kind === "string" && card.assignee.kind.trim() !== ""
        ? card.assignee.kind.trim()
        : "";
  const pinnedAssigneeKind = LLM_MODEL_ACTOR_KINDS.includes(rawAssigneeKind)
    ? rawAssigneeKind
    : null;
  const routing = routingOverride ?? card?.routing ?? null;
  let actorKind = platform.effective;
  let requestedModel = null;
  let routingRuleId = null;
  let routingReason = null;
  if (routing !== null && typeof routing === "object") {
    const routedKind =
      typeof routing.actorKind === "string" && routing.actorKind.trim() !== ""
        ? routing.actorKind.trim()
        : null;
    const isInstalled =
      routedKind !== null &&
      (role === null ||
        (Array.isArray(role.installedOn) && role.installedOn.includes(routedKind)) ||
        role.platform === routedKind);
    const isAvail =
      routedKind !== null &&
      (typeof opts.kindAvailable !== "function" || opts.kindAvailable(routedKind));
    const matchesPinned =
      routedKind !== null &&
      (pinnedAssigneeKind === null || routedKind === pinnedAssigneeKind);
    const routedFeasible = routedKind !== null && isInstalled && isAvail && matchesPinned;

    if (routedKind !== null && !routedFeasible) {
      requestedModel = null;
      routingRuleId = null;
      routingReason =
        typeof routing.routingReason === "string" && routing.routingReason.trim() !== ""
          ? `${routing.routingReason.trim()}; fallback to default (${actorKind ?? "none"}): routed kind ${routedKind} infeasible`
          : `fallback to default (${actorKind ?? "none"}): routed kind ${routedKind} infeasible`;
    } else {
      if (routedFeasible) {
        actorKind = routedKind;
      }
      const targetMatchesPinned =
        pinnedAssigneeKind === null || actorKind === pinnedAssigneeKind;
      if (actorKind !== null && targetMatchesPinned) {
        if (typeof routing.requestedModel === "string" && routing.requestedModel.trim() !== "") {
          requestedModel = routing.requestedModel.trim();
        }
        if (typeof routing.routingRuleId === "string" && routing.routingRuleId.trim() !== "") {
          routingRuleId = routing.routingRuleId.trim();
        }
        if (typeof routing.routingReason === "string" && routing.routingReason.trim() !== "") {
          routingReason = routing.routingReason.trim();
        }
      }
    }
  }
  return {
    isReview: review,
    executorReady: !review || role !== null,
    roleSet,
    role,
    primaryKind,
    actorKind,
    platformFallback: actorKind === platform.effective ? (platform.fallback ?? null) : null,
    files: role === null ? null : roleVariant(role, actorKind),
    assignmentMismatch: null,
    requestedModel,
    routingRuleId,
    routingReason,
  };
}

/**
 * The dispatch's role must be the one the card's assignee names, unless the poll
 * deliberately re-routed it to Worker. `null` means "no mismatch to report".
 *
 * @param {object|undefined} card the candidate projection
 * @param {boolean} review
 * @param {object|null} role the selected role
 * @param {object|null} roleSet
 * @returns {string|null}
 */
function assignmentMismatch(card, review, role, roleSet) {
  if (review) return null;
  const override =
    typeof card?.reassign?.to === "string" && card.reassign.to.trim() !== "" ? card.reassign.to : null;
  // Two projections reach this check: the poll's candidate carries the assignee
  // as a string (`assignee`, `assignee_kind`), while the patrol's `issue list`
  // Task DTO carries an actor-ref object (`assignee.display_name`/`assignee.id`)
  // beside the scalar `assignee_id`/`assignee_kind`. Reading only the string form
  // silently skipped the patrol, which then dispatched as the holder — the very
  // cross-role execution ADR 0015 removes.
  const assignee = cardAssignee(card);
  const assigned =
    assignee.name !== null && String(assignee.kind ?? "").trim().toLowerCase() !== HUMAN_KIND;
  const expectedName = override ?? (assigned ? assignee.name : null);
  if (expectedName === null) return null;
  const expected = roleSet === null ? null : selectRole(roleSet, expectedName, ROLE_LANE.WORKER);
  if (role !== null && expected !== null && role.agent.toLowerCase() === expected.agent.toLowerCase()) {
    return null;
  }
  return (
    `card ${card?.identifier ?? "?"} is assigned to ${expectedName}, ` +
    `but the dispatch selected ${role?.agent ?? "no role"}`
  );
}

/**
 * The card's assignee, whichever projection shape it has.
 *
 * @param {object|undefined} card a candidate projection or a wire Task DTO
 * @returns {{name: string|null, kind: string|null}}
 */
function cardAssignee(card) {
  const ref = card?.assignee;
  let name = null;
  let kind = null;
  if (typeof ref === "string") {
    name = ref.trim() === "" ? null : ref;
  } else if (ref !== null && typeof ref === "object") {
    if (typeof ref.display_name === "string" && ref.display_name.trim() !== "") {
      name = ref.display_name;
    } else if (typeof ref.id === "string" && ref.id.trim() !== "") {
      name = ref.id;
    }
    if (typeof ref.kind === "string" && ref.kind.trim() !== "") kind = ref.kind;
  }
  if (name === null) {
    const id = card?.assignee_id;
    if (typeof id === "string" && id.trim() !== "") name = id;
  }
  const scalarKind = card?.assignee_kind;
  if (typeof scalarKind === "string" && scalarKind.trim() !== "") kind = scalarKind;
  return { name, kind };
}

export function wakeHandoff(opts, config, action, card, resident = false, routingOverride = null) {
  const target = resolveRoleTarget(opts, config, action, card, routingOverride);
  const {
    isReview,
    executorReady,
    roleSet,
    role,
    actorKind,
    files,
    assignmentMismatch = null,
    requestedModel = null,
    routingRuleId = null,
    routingReason = null,
  } = target;
  // The director skill is discovered by its entry point; its references stay
  // inside the skill. Only the entry path (a fallback pointer) and the round
  // protocol path (a convenience for the worker) cross this boundary.
  const director = roleSet?.director ?? null;
  const directorSkillPath =
    director?.exists === true && typeof director.skillDir === "string"
      ? join(director.skillDir, "SKILL.md")
      : null;
  // The resident pool loads the role skill when the session opens — a
  // `/<skill>` message on a host that expands it, or inside the adapter
  // (`developerInstructions`, `--append-system-prompt`). A resident session's
  // envelope then carries the card and the board moves, not the role layer or
  // the skill paths: a review card gets its own lean envelope, exactly like a
  // worker. A deployment without a role, or with a role whose SKILL.md is
  // missing, keeps the full handoff: there is no skill to load.
  const skillMode = skillLoadMode(actorKind);
  const skillReady =
    skillMode === "opener" ||
    (skillMode === "inline" && typeof files?.workflow === "string");
  const lean = resident === true && role !== null && skillReady;
  // An inline lane got no opener message, so the envelope carries the
  // attribution the agent must put on every board write.
  const flags =
    skillMode === "inline"
      ? `${action.agent ? `--agent ${action.agent} ` : ""}--actor-kind=${actorKind}`
      : null;

  const handoff = lean
    ? isReview
      ? buildReviewEnvelope({
          card: card ?? { identifier: action.identifier },
        })
      : buildResidentEnvelope({
          card: card ?? { identifier: action.identifier },
          flags,
        })
    : isReview
      ? buildReviewHandoff({
          card: card ?? { identifier: action.identifier },
          agent: action.agent,
          actorKind,
          role,
          roleWorkflowPath: files?.workflow ?? null,
          reviewerHandoff: readRoleText(files?.reviewerHandoff),
          reviewerHandoffPath: files?.reviewerHandoff ?? null,
          directorSkillPath,
        })
      : buildHandoff({
          card: card ?? { identifier: action.identifier },
          agent: action.agent,
          actorKind,
          role,
          roleWorkflowPath: files?.workflow ?? null,
          selfCheckPath: files?.selfCheck ?? null,
          directorSkillPath,
        });
  // Only claim the role as the card's named agent when the manifest actually names
  // this assignee. A worker card may still fall back to the default worker role;
  // the handoff is built from the selected role either way.
  const agentRole =
    role && role.agent.toLowerCase() === String(action.agent ?? "").toLowerCase()
      ? role.agent
      : null;
  return {
    isReview,
    executorReady,
    role: isReview ? "reviewer" : ROLE_LANE.WORKER,
    agentRole,
    // `null` means "no kind that carries this role can start": the caller must
    // report and refuse the dispatch instead of spawning on a wrong platform.
    actorKind,
    requestedModel,
    routingRuleId,
    routingReason,
    platformFallback: target.platformFallback,
    assignmentMismatch,
    roleWarnings: roleSet?.warnings ?? [],
    handoff,
  };
}

/**
 * The queue row's handoff fields, shared by poll and patrol. Every row names
 * its own card session; a review card is no different from a worker card.
 *
 * @param {{opts: object, config: object, action: object, card?: object, projectDir?: string|null, round?: number, resident?: boolean, routing?: object|null}} input
 */
export function buildHandoffRow(input = {}) {
  const {
    opts,
    config,
    action,
    card,
    projectDir = null,
    round = 1,
    resident = false,
    routing = null,
  } = input;
  const result = wakeHandoff(opts, config, action, card, resident === true, routing);
  return {
    ...result,
    // The queue row carries the kind so the pool keys the session by
    // (actor_kind, worker_key) and never resumes a session across kinds.
    actor_kind: result.actorKind,
    requested_model: result.requestedModel ?? null,
    routing_rule_id: result.routingRuleId ?? null,
    routing_reason: result.routingReason ?? null,
    worker_key: workerKey(action.identifier, round),
  };
}

/** Read a validated role file; a race with an editor degrades to no text. */
function readRoleText(path) {
  if (typeof path !== "string" || path === "") return null;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}


/** A notify command may hang; the pass must not hang with it. */
const NOTIFY_TIMEOUT_MS = 10_000;
const NOTIFY_HELPER_OVERHEAD_MS = 5_000;
const NOTIFY_EXEC_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "notify-exec.mjs");

/**
 * The one alert a cadence emits when no resident pool can dispatch: poll claims
 * nothing and worker/reviewer dispatch is paused. The caller runs once per
 * cadence, so this is "at most one per cadence" without a dedupe file.
 *
 * @param {object} opts
 * @param {(line: string) => void} log
 * @param {{reason?: string|null}} pool
 * @param {(alert: object) => void} [notify]
 */
export function notifyNoResident(opts, log, pool, notify = notifyReal(opts, log)) {
  notify({
    kind: "no_resident",
    severity: "warning",
    actorKind: opts.actorKind,
    reason: pool?.reason ?? UNKNOWN_VALUE,
    message: "no resident session pool — worker/reviewer dispatch is paused; poll skipped",
    at: new Date().toISOString(),
  });
}

/**
 * Whether `--notify` names a bare `.mjs`/`.js`/`.cjs` script path (rather than a
 * shell command line) that should be launched directly through `process.execPath`
 * with an argument array. Windows cannot execute `.mjs` files through `cmd.exe`
 * shebangs, and launching directly also preserves paths containing spaces.
 *
 * @param {string} command
 * @returns {boolean}
 */
function isDirectNodeScript(command) {
  const trimmed = String(command).trim();
  if (!/\.(?:m|c)?js$/i.test(trimmed)) return false;
  if (/[|&;<>`$"']/.test(trimmed)) return false;
  if (existsSync(trimmed)) return true;
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/|\.\.?[\\/])/.test(trimmed)) {
    return !/\s+(?:--?|[A-Za-z]:[\\/]|\/|\.\.?[\\/])/.test(trimmed);
  }
  return !/\s/.test(trimmed);
}

export function notifyReal(
  opts,
  log,
  {
    timeoutMs = NOTIFY_TIMEOUT_MS,
    killGraceMs = NOTIFY_KILL_GRACE_MS,
    spawn = null,
    execPath = process.execPath,
    platform = process.platform,
  } = {},
) {
  return (alert) => {
    // A loop started without `--notify` has no delivery path. Say so and return
    // false: the SLA pass must not record the alert as delivered, or the first
    // alert is suppressed forever by the ledger.
    if (!opts.notify) {
      log("notify: no --notify command configured — the alert was not delivered", { level: "warn" });
      return false;
    }
    const command = String(opts.notify).trim();
    const direct = isDirectNodeScript(command);
    const input = JSON.stringify(alert);
    let run;
    if (typeof spawn === "function") {
      const spawnOpts = {
        input,
        encoding: "utf8",
        timeout: timeoutMs,
        killSignal: "SIGTERM",
        windowsHide: true,
      };
      run = direct
        ? spawn(execPath, [command], spawnOpts)
        : spawn(command, { ...spawnOpts, shell: true });
    } else {
      const helperEnv = { ...process.env };
      delete helperEnv.NODE_V8_COVERAGE;
      const outerTimeoutMs = Math.max(1, timeoutMs) + Math.max(1, killGraceMs) + NOTIFY_HELPER_OVERHEAD_MS;
      const helper = spawnSync(process.execPath, [NOTIFY_EXEC_ENTRY], {
        input: JSON.stringify({
          command: direct ? execPath : command,
          args: direct ? [command] : null,
          shell: !direct,
          input,
          timeoutMs,
          killGraceMs,
          platform,
        }),
        encoding: "utf8",
        timeout: outerTimeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
        env: helperEnv,
      });
      if (helper.error?.code === "ETIMEDOUT") {
        log(`notify timed out after ${timeoutMs}ms`);
        return false;
      }
      if (helper.error) {
        log(`notify failed: ${helper.error.message}`, { level: "warn" });
        return false;
      }
      try {
        run = JSON.parse(String(helper.stdout ?? ""));
      } catch {
        log(`notify failed: helper exited ${helper.status ?? UNKNOWN_VALUE}`, { level: "warn" });
        return false;
      }
    }
    // `spawnSync` reports a timeout as ETIMEDOUT on some platforms and as a
    // SIGTERM kill with no status on others; both mean the same thing here.
    if (run.timedOut === true || run.error?.code === "ETIMEDOUT" || (run.signal === "SIGTERM" && run.status === null)) {
      log(`notify timed out after ${timeoutMs}ms`);
      return false;
    }
    if (run.error) {
      log(`notify failed: ${run.error.message}`, { level: "warn" });
      return false;
    }
    if (run.status !== 0) {
      log(`notify exited ${run.status}`);
      return false;
    }
    return true;
  };
}
