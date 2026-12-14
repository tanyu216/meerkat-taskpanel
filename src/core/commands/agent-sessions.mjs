/**
 * Agent session use-cases — the "which conversation was working on this card"
 * trail, and the resume key (§4.1).
 */

import { normalizeSessionRouting } from "../domain/llm-routing.mjs";
import {
  SESSION_SUMMARY_WINDOW_MS,
  normalizeSessionSummaryWindow,
  normalizeSessionTelemetry,
} from "../domain/session-telemetry.mjs";
import { pidMatches, processStartToken } from "../../foundation/daemon-state.mjs";
import { ACTIVITY_EVENT, SESSION_STATUS } from "../../foundation/board-vocabulary.mjs";
import { TERMINAL_STATUSES } from "../../foundation/constants.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { requireSessionMeta } from "../storage/repositories/agent-sessions.mjs";
import { isProcessAlive } from "../storage/writer-lock.mjs";
import { transaction } from "../storage/unit-of-work.mjs";
import { BOARD_ACTOR, actorOf } from "./context.mjs";

/**
 * Is this session row a conversation that is running *right now*?
 *
 * The **one** liveness predicate. A row qualifies when it is `running`, records
 * a pid, and that pid is still the process the row was registered for:
 * `pidMatches` compares the live process's start token with the one recorded at
 * registration (`meta.pid_start`), so a reused pid is dead to this row. A
 * missing token — a row written before tokens existed, or a platform that
 * cannot report one — degrades to the pid-only answer, the behaviour before the
 * token existed.
 *
 * `isAlive` is injectable so a caller (a test) answers liveness without a real
 * process; production uses the repo's `process.kill(pid, 0)` rule (`ESRCH`
 * dead, `EPERM` alive, anything else — including a null pid — "not proven").
 *
 * @param {object} row an `agent_sessions` row (camelCase fields)
 * @param {{isAlive?: (pid: number) => boolean}} [options]
 * @returns {boolean}
 */
export function isSessionLive(row, options = {}) {
  if (row === null || row === undefined || row.status !== SESSION_STATUS.RUNNING) return false;
  if (row.pid === null || row.pid === undefined) return false;
  return pidMatches(row.pid, row.meta?.pid_start, {
    isAlive: typeof options.isAlive === "function" ? options.isAlive : isProcessAlive,
  });
}

/**
 * The cards whose session is genuinely live — the batch form of
 * `isSessionLive`.
 *
 * This is the **one** derivation of the wire's `live_session`. It reads the
 * board's own `agent_sessions` rows and nothing the loop keeps privately, and it
 * takes a batch so both the board list (one query) and a single-card read share
 * the same predicate. A claim or a heartbeat is not a session and never counts.
 *
 * @param {object} repos
 * @param {string[]} taskIds
 * @returns {Set<string>}
 */
export function liveSessionTaskIds(repos, taskIds) {
  const live = new Set();
  for (const row of repos.sessions.listRunningByTasks(taskIds)) {
    if (isSessionLive(row)) live.add(row.taskId);
  }
  return live;
}

/**
 * The running run that would share this card with a new one, if any.
 *
 * **Mirror of the partial unique index `ux_sessions_one_inflight` (0014)** —
 * `UNIQUE(agent_sessions.task_id) WHERE status = 'running'`, this table's
 * single-state spelling of Multica's per-issue queue guard. The index is the
 * enforcement for every writer, including a registration this read can race
 * with; the predicate only repeats it in JS so the common refusal is a
 * `SESSION_IN_FLIGHT` sentence instead of a raw constraint failure. A row under
 * the caller's own natural key `(seg, ownerKind, owner)` (0015 / ADR 0052) is
 * never a twin: re-registering the same platform lane is the
 * `ux_sessions_natural` upsert path, which flips that row in place; a running
 * row under a different `ownerKind` IS a twin run and is refused.
 *
 * @param {object} repos @param {string} taskId @param {{seg: string, owner: string, ownerKind?: string, status: string}} lane
 *   `status` is the registration's own target status — a write that does not
 *   land `running` starts no run and cannot conflict, exactly as the index only
 *   constrains rows that are `running`.
 * @returns {object|null} the conflicting row (camelCase), or `null`
 */
export function inflightRun(repos, taskId, { seg, owner, ownerKind, status }) {
  if (status !== SESSION_STATUS.RUNNING) return null;
  return (
    repos.sessions.listByTask(taskId).find(
      (row) =>
        row.status === SESSION_STATUS.RUNNING &&
        (row.seg !== seg ||
          row.owner !== owner ||
          (ownerKind !== undefined && row.ownerKind !== ownerKind)),
    ) ?? null
  );
}

/**
 * @param {object} ctx
 * @param {{taskId: string, seg: string, owner?: string, actor?: object, ownerKind: string, sessionId: string, phase?: string|null, pid?: number|null, status?: string, goal?: string, meta?: object, telemetry?: object}} input
 *   `telemetry` is the snake_case body object (plan §7.2); it is validated here
 *   and written flat. An omitted field keeps its recorded value.
 */
export function registerSession(ctx, input) {
  const actor = actorOf(input.actor ?? { kind: BOARD_ACTOR.kind, id: input.owner ?? BOARD_ACTOR.id });
  const owner = input.owner ?? actor.id;
  const now = ctx.now();
  // Validate before the transaction opens: a bad snapshot is a refusal, not a
  // half-written row.
  const telemetry = normalizeSessionTelemetry(input.telemetry);
  const routing = normalizeSessionRouting({
    requestedModel: input.requestedModel,
    routingRuleId: input.routingRuleId,
    routingReason: input.routingReason,
  });
  const pid = input.pid ?? null;
  // Check the caller's `meta` before the spread below: a spread over a string
  // or an array turns it into an index object, which the repository would then
  // accept as a valid object. The repository applies the same rule to its own
  // callers, so a non-object `meta` is refused on every path.
  requireSessionMeta(input.meta);
  // The pid alone cannot survive reuse, so the row records the process's start
  // token beside it. No pid means nothing to identify and the key is not written
  // at all; a platform that cannot report a token writes `null`, which
  // `isSessionLive` reads as the pid-only fallback. Writing the value — even
  // null — on every registration is deliberate: a token left from a previous
  // process at the same pid would be a false mismatch.
  const meta = pid === null
    ? input.meta
    : { ...(input.meta ?? {}), pid_start: processStartToken(pid) };

  return transaction(
    ctx.db,
    () => {
      const task = ctx.repos.tasks.requireAnyRef(input.taskId);
      // The in-flight-run guard, checked inside the write transaction (the mirror
      // above names the index that backs it up). `registerSession` is the loop's
      // dispatch write, so this refusal is the board telling a duplicated
      // dispatcher to stand down — `SESSION_IN_FLIGHT`, never a constraint error.
      const twin = inflightRun(ctx.repos, task.id, {
        seg: input.seg,
        owner,
        ownerKind: input.ownerKind,
        status: input.status ?? SESSION_STATUS.RUNNING,
      });
      if (twin !== null) {
        throw new DomainError(ERROR_CODE.SESSION_IN_FLIGHT, {
          message: `card ${input.taskId} already has an in-flight run (${twin.seg}/${twin.owner}, registered ${twin.ts}); close it before starting another`,
          details: { taskId: task.id, seg: twin.seg, owner: twin.owner, registeredAt: twin.ts },
        });
      }
      const session = ctx.repos.sessions.upsertByNaturalKey({
        taskId: task.id,
        seg: input.seg,
        owner,
        ownerKind: input.ownerKind,
        sessionId: input.sessionId,
        phase: input.phase ?? null,
        pid,
        status: input.status ?? SESSION_STATUS.RUNNING,
        ts: now,
        // Pass `undefined` through: the repository keeps the recorded goal on a
        // re-registration that does not mention it.
        goal: input.goal,
        // 0017 / ADR 0055 — dispatch-time routing provenance (omitted keeps prior values).
        requestedModel: routing.requestedModel,
        routingRuleId: routing.routingRuleId,
        routingReason: routing.routingReason,
        // The same rule for meta: an omitted object keeps the recorded keys, a
        // supplied one merges into them.
        meta,
        telemetry,
        dispatchedAt: input.dispatchedAt,
        expectedStatus: input.expectedStatus,
        expectedDispatchGen: input.expectedDispatchGen,
        expectedDispatchedAt: input.expectedDispatchedAt,
      });
      ctx.repos.activities.append({
        taskId: task.id,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.SESSION_REGISTERED,
        changes: { sessionId: session.id, seg: session.seg, ownerKind: session.ownerKind, phase: session.phase },
        createdAt: now,
      });
      return session;
    },
    { op: "sessions.register" },
  );
}

/**
 * Close a session by its row id, or by its natural key `(task, seg, owner[, ownerKind])`.
 *
 * The natural key is the one a caller can derive before it has listed anything
 * (`session id` returns the deterministic id; the key is what produced it), so
 * a resumed conversation can close itself without a read first.
 *
 * @param {object} ctx
 * @param {{sessionId?: string, taskId?: string, seg?: string, owner?: string, ownerKind?: string, actor?: object, status?: "closed"|"failed", meta?: object, telemetry?: object}} input
 *   `meta` is the close's opaque metadata merge — the settle analytics
 *   (`role`/`duration_ms`/`tokens_*`/`cost_usd`/`outcome`) ride here. Like
 *   telemetry, an omitted object keeps the recorded keys; a supplied one
 *   merges shallowly over them.
 */
export function closeSession(ctx, input) {
  const actor = actorOf(input.actor ?? BOARD_ACTOR);
  const now = ctx.now();
  // Close is a merge: a reaper or a caller with no snapshot passes nothing and
  // the recorded telemetry survives (0013, plan §10).
  const telemetry = normalizeSessionTelemetry(input.telemetry);
  requireSessionMeta(input.meta);

  return transaction(
    ctx.db,
    () => {
      const session = input.sessionId !== undefined
        ? ctx.repos.sessions.close(input.sessionId, {
            ts: now,
            status: input.status ?? SESSION_STATUS.CLOSED,
            meta: input.meta,
            telemetry,
            expectedDispatchGen: input.expectedDispatchGen,
            expectedDispatchedAt: input.expectedDispatchedAt,
          })
        : ctx.repos.sessions.closeByNaturalKey(input.taskId, input.seg, input.owner, {
            ownerKind: input.ownerKind,
            ts: now,
            status: input.status ?? SESSION_STATUS.CLOSED,
            meta: input.meta,
            telemetry,
            expectedDispatchGen: input.expectedDispatchGen,
            expectedDispatchedAt: input.expectedDispatchedAt,
          });
      ctx.repos.activities.append({
        taskId: session.taskId,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.SESSION_CLOSED,
        changes: { sessionId: session.id, status: session.status },
        createdAt: now,
      });
      // BM-12: settle all open (pending/retryable) supplements for this run in
      // the same transaction so neither closeSession nor reapDeadSessions leaves
      // dangling pending supplements, and emit one `supplement_receipt` per row.
      if (ctx.repos.supplements !== undefined) {
        const closedSupplements = ctx.repos.supplements.failOpenForRun({
          sessionId: session.id,
          dispatchGen: session.dispatchGen,
          now,
        });
        for (const supp of closedSupplements) {
          ctx.repos.activities.append({
            taskId: session.taskId,
            actorKind: actor.kind,
            actorId: actor.id,
            event: ACTIVITY_EVENT.SUPPLEMENT_RECEIPT,
            changes: {
              supplement_id: supp.id,
              session_id: supp.sessionId,
              dispatch_gen: supp.dispatchGen,
              seq: supp.seq,
              status: supp.status,
              attempts: supp.attempts,
              failure_reason: supp.failureReason,
            },
            createdAt: now,
          });
        }
      }
      return session;
    },
    { op: "sessions.close" },
  );
}

/**
 * Close the `running` session rows whose process is gone.
 *
 * This is the board's own answer to "nobody survived to write `session_closed`":
 * a pool killed with `SIGKILL`, a board write that failed, a machine that went
 * away. It is not a second status source — it closes through `closeSession`, so
 * the row and its `session_closed` activity are exactly what a live writer would
 * have produced, and the existing SSE cursor delivers the frame with no client
 * change.
 *
 * Four conditions, in this order: `running` (the repository read), a non-null
 * pid (nothing can prove a pid-less row dead), a row at least `graceMs` old
 * (`ts` is the last registration), and the shared `isSessionLive` judgment. The
 * grace window is what keeps a just-registered row from being judged on a pid
 * the platform could not read yet.
 *
 * The closing rows are `failed`, never `closed`: a conversation that died
 * without saying goodbye is not a clean end.
 *
 * @param {object} ctx
 * @param {{graceMs?: number}} [input] `graceMs` defaults to 0 (tests decide; the
 *   daemon passes `SESSION_REAP_GRACE_MS`)
 * @returns {{scanned: number, reaped: object[]}} the rows it closed
 */
export function reapDeadSessions(ctx, input = {}) {
  const graceMs = Number.isFinite(input.graceMs) ? Math.max(0, input.graceMs) : 0;
  const cutoff = Date.parse(ctx.now()) - graceMs;
  const rows = ctx.repos.sessions.listRunning();
  const reaped = [];
  for (const row of rows) {
    const registeredAt = Date.parse(row.ts);
    // An unreadable or future stamp is not proof of age; leave the row alone.
    if (!Number.isFinite(registeredAt) || registeredAt > cutoff) continue;
    const hasPid = row.pid !== null && row.pid !== undefined;
    const dead = hasPid && !isSessionLive(row);
    // TP-0806 — a resident pool child keeps its pid alive across turns, so a
    // terminal card (`done`/`canceled`) whose settle close was missed must be
    // closed once past grace even when `isSessionLive(row)` is true.
    const taskTerminal = TERMINAL_STATUSES.includes(row.taskStatus);
    if (!dead && !taskTerminal) continue;
    try {
      reaped.push(
        closeSession(ctx, {
          sessionId: row.id,
          status: dead ? SESSION_STATUS.FAILED : SESSION_STATUS.CLOSED,
          expectedDispatchGen: row.dispatchGen,
          expectedDispatchedAt: row.dispatchedAt,
        }),
      );
    } catch (err) {
      // BM-08 — a row that already finished (`closed`) or advanced to a newer
      // dispatch generation between `listRunning` and `closeSession` loses its
      // CAS fence cleanly instead of clobbering the winner.
      if (err?.code === ERROR_CODE.SESSION_STALE_DISPATCH || err?.code === ERROR_CODE.INVALID_TRANSITION) {
        continue;
      }
      throw err;
    }
  }
  return { scanned: rows.length, reaped };
}

/**
 * A card's sessions, or the board's sessions across cards.
 *
 * `taskId` selects the per-card read (oldest first). Without it, the global read
 * requires at least one filter — an unfiltered scan of every session on the
 * board is not a useful answer and would grow without bound.
 *
 * @param {object} ctx
 * @param {{taskId?: string, owner?: string, ownerKind?: string, status?: string, limit?: number}} [input]
 */
export function listSessions(ctx, input = {}) {
  if (input.taskId !== undefined) return ctx.repos.sessions.listByTask(input.taskId);
  if (
    (input.owner === undefined || input.owner === "") &&
    (input.ownerKind === undefined || input.ownerKind === "") &&
    (input.status === undefined || input.status === "")
  ) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "a board-wide session read needs --owner, --owner-kind or --status",
      details: { fields: ["owner", "ownerKind", "status"] },
      hint: { fix: "pass --owner <name> (or --status running) to bound the read" },
    });
  }
  return ctx.repos.sessions.list(input);
}

/**
 * TP-0612 — read-only 7d session observability summary grouped by `(role, owner_kind)`.
 *
 * Computes the `[since, until]` bounds from the context clock (`ctx.now()`),
 * validates the fixed `window` vocabulary (`7d`), and delegates the aggregation
 * formula to the repository's single SQL/JSON1 query.
 *
 * @param {object} ctx
 * @param {{window?: string}} [input]
 */
export function summarizeSessions(ctx, input = {}) {
  const window = normalizeSessionSummaryWindow(input.window);
  const until = ctx.now();
  const since = new Date(Date.parse(until) - SESSION_SUMMARY_WINDOW_MS[window]).toISOString();
  const entries = ctx.repos.sessions.summarize({ since, until });
  return { window, since, until, entries };
}
