/**
 * Agent sessions — the resume trail (§4.1, ADR 0052).
 *
 * The natural key is `(task_id, seg, owner_kind, owner)`; the primary key is
 * the UUIDv5 of those four (preserving an existing pre-0015 row's id on
 * same-platform re-registration), so a segmented agent that restarts on the
 * same platform lands on the same row while cross-platform runs of the same
 * role stay isolated with independent telemetry.
 */

import {
  canTransitionSession,
  isTerminalSessionStatus,
} from "../../domain/session-state.mjs";
import {
  TELEMETRY_FIELDS,
  TELEMETRY_RESET_FIELDS,
  asTelemetryList,
  decodeTelemetryList,
} from "../../domain/session-telemetry.mjs";
import { SESSION_STATUS, TURN_OUTCOME } from "../../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../../foundation/errors.mjs";
import { sessionId as deriveSessionId } from "../../../foundation/ids.mjs";
import { mapSqliteError } from "../sqlite-errors.mjs";

const CAMEL = {
  id: "id",
  task_id: "taskId",
  seg: "seg",
  owner: "owner",
  owner_kind: "ownerKind",
  session_id: "sessionId",
  phase: "phase",
  pid: "pid",
  status: "status",
  ts: "ts",
  goal: "goal",
  requested_model: "requestedModel",
  routing_rule_id: "routingRuleId",
  routing_reason: "routingReason",
  meta_json: "meta",
  dispatch_gen: "dispatchGen",
  dispatched_at: "dispatchedAt",
};

/**
 * Telemetry DTO field → column (0013).
 *
 * Kept apart from `CAMEL` because telemetry is merged by its own rule (omitted
 * keeps, a changed `usage_session` resets) rather than the identity fields'
 * plain merge. The two list fields are TEXT-encoded JSON in the column and
 * arrays in the DTO.
 */
const TELEMETRY_COLUMNS = Object.freeze({
  usageSession: "usage_session",
  model: "model",
  models: "models_json",
  roleSkill: "role_skill",
  roleSkillSource: "role_skill_source",
  skills: "skills_json",
  tokensInput: "tokens_input",
  tokensOutput: "tokens_output",
  tokensCacheRead: "tokens_cache_read",
  tokensCacheWrite: "tokens_cache_write",
  costUsd: "cost_usd",
  startedAt: "started_at",
  activeMs: "active_ms",
  lastTurnMs: "last_turn_ms",
  turns: "turns",
  tokenSource: "token_source",
  runtimeVersion: "runtime_version",
});

/** The list-valued telemetry fields (JSON TEXT in the row, arrays in the DTO). */
const TELEMETRY_LISTS = Object.freeze(["models", "skills"]);

/** The telemetry columns in the one order every statement binds them. */
const TELEMETRY_COLUMN_NAMES = Object.freeze(Object.values(TELEMETRY_COLUMNS));

/**
 * The telemetry values one row carries, as the flat camelCase DTO.
 * @param {object} row
 */
function telemetryFromRow(row) {
  const out = {};
  for (const [field, column] of Object.entries(TELEMETRY_COLUMNS)) {
    out[field] = row?.[column] === undefined ? null : row[column];
  }
  out.models = decodeTelemetryList(row?.models_json);
  out.skills = decodeTelemetryList(row?.skills_json);
  return out;
}

/**
 * The values to write for one register/close (plan §5.3).
 *
 * A supplied field replaces; an omitted one keeps the recorded value (this is
 * what keeps a cold restart from erasing a good snapshot). The one exception is
 * a **changed `usage_session`**: the values that belong to the old conversation
 * are cleared, because the new conversation has not reported them yet — and an
 * empty value there would otherwise be indistinguishable from a stale one.
 *
 * @param {object|null|undefined} current the stored row, `null` when none
 * @param {Record<string, unknown>|undefined} incoming flat camelCase telemetry
 * @returns {Record<string, unknown>}
 */
function mergeTelemetry(current, incoming) {
  const stored = current === undefined || current === null ? null : telemetryFromRow(current);
  const changed =
    stored !== null &&
    typeof stored.usageSession === "string" &&
    stored.usageSession !== "" &&
    typeof incoming?.usageSession === "string" &&
    incoming.usageSession !== stored.usageSession;
  const out = {};
  for (const field of TELEMETRY_FIELDS) {
    if (incoming !== undefined && incoming[field] !== undefined) {
      out[field] = incoming[field];
      continue;
    }
    if (changed && TELEMETRY_RESET_FIELDS.includes(field)) {
      out[field] = TELEMETRY_LISTS.includes(field) ? [] : null;
      continue;
    }
    out[field] = stored === null
      ? (TELEMETRY_LISTS.includes(field) ? [] : null)
      : stored[field];
  }
  return out;
}

/** Telemetry DTO → bound column values, in `TELEMETRY_COLUMN_NAMES` order (lists as JSON). */
function telemetryBindings(telemetry) {
  return Object.keys(TELEMETRY_COLUMNS).map((field) =>
    TELEMETRY_LISTS.includes(field) ? JSON.stringify(asTelemetryList(telemetry[field])) : telemetry[field] ?? null,
  );
}

/**
 * A session's opaque metadata. A broken or non-object value reads as an empty
 * object, the same rule `tasks.meta_json` follows: a bad value must not break a
 * read.
 * @param {unknown} text
 */
function decodeMeta(text) {
  if (typeof text !== "string" || text === "") return {};
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** camelCase field → column, for the merge above. */
function toColumn(field) {
  return Object.entries(CAMEL).find(([, name]) => name === field)[0];
}

/**
 * A session's `meta`, when supplied, must be a JSON object.
 *
 * Exported because the command layer merges `pid_start` into `meta` before this
 * repository sees it, and a spread over a string or an array reads as an index
 * object — the caller's bad value would never reach this guard. Both callers
 * apply the same rule, so the refusal is identical on every registration path.
 *
 * @param {unknown} meta
 */
export function requireSessionMeta(meta) {
  if (meta !== undefined && (meta === null || typeof meta !== "object" || Array.isArray(meta))) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "agent session meta must be an object",
      details: { field: "meta", received: meta === null ? "null" : typeof meta },
    });
  }
}

const SELECT_SESSION_WITH_TASK = `
  SELECT s.*, t.identifier AS task_identifier, t.title AS task_title, t.status AS task_status
  FROM agent_sessions s
  LEFT JOIN tasks t ON t.id = s.task_id
`;

function selectSessionById(db, id) {
  return db.prepare(`${SELECT_SESSION_WITH_TASK} WHERE s.id = ?`).get(id);
}

/** @param {object} row */
export function agentSessionFromRow(row) {
  if (row === null || row === undefined) return null;
  const out = {};
  for (const [column, field] of Object.entries(CAMEL)) {
    out[field] = row[column] === undefined ? null : row[column];
  }
  out.taskIdentifier = row.task_identifier ?? null;
  out.taskTitle = row.task_title ?? null;
  out.taskStatus = row.task_status ?? null;
  // `meta_json` is TEXT; the DTO carries the decoded object, never the string.
  out.meta = decodeMeta(row.meta_json);
  // 0013 — the telemetry columns are part of the same record. The two lists are
  // TEXT-encoded arrays and read back as arrays, like `meta` reads back as an
  // object; the scalars pass through (NULL stays NULL, never 0).
  Object.assign(out, telemetryFromRow(row));
  return out;
}

/** Normalize an optional `expectedStatus` guard into a closed list, or `null`. */
function normalizeExpectedStatuses(expectedStatus) {
  if (expectedStatus === undefined || expectedStatus === null) return null;
  return Array.isArray(expectedStatus) ? expectedStatus.map(String) : [String(expectedStatus)];
}

/** Build the CAS `WHERE` clause and bindings for one guarded session UPDATE. */
function buildCasWhere({ id, allowedStatuses, expectedDispatchGen, expectedDispatchedAt }) {
  const clauses = ["id = ?"];
  const params = [id];
  if (Array.isArray(allowedStatuses) && allowedStatuses.length > 0) {
    clauses.push(`status IN (${allowedStatuses.map(() => "?").join(", ")})`);
    params.push(...allowedStatuses);
  }
  if (expectedDispatchGen !== undefined && expectedDispatchGen !== null) {
    clauses.push("dispatch_gen = ?");
    params.push(Number(expectedDispatchGen));
  }
  if (expectedDispatchedAt !== undefined && expectedDispatchedAt !== null) {
    clauses.push("dispatched_at = ?");
    params.push(String(expectedDispatchedAt));
  }
  return { sql: clauses.join(" AND "), params };
}

/**
 * Diagnose why a guarded CAS UPDATE matched 0 rows and throw the exact domain error.
 *
 * Fence mismatch (`expectedDispatchGen` / `expectedDispatchedAt`) is reported as
 * `SESSION_STALE_DISPATCH` (409) before status checks so a stale generation
 * always learns it was superseded.
 */
function throwCasMiss(db, id, { targetStatus, expectedStatuses, expectedDispatchGen, expectedDispatchedAt }) {
  const row = db.prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id);
  if (row === undefined) {
    throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no agent session ${id}`, details: { id } });
  }
  if (
    expectedDispatchGen !== undefined &&
    expectedDispatchGen !== null &&
    Number(row.dispatch_gen) !== Number(expectedDispatchGen)
  ) {
    throw new DomainError(ERROR_CODE.SESSION_STALE_DISPATCH, {
      message: `agent session ${id} is at dispatch generation ${row.dispatch_gen}, not ${expectedDispatchGen}`,
      details: { id, expectedDispatchGen: Number(expectedDispatchGen), actualDispatchGen: Number(row.dispatch_gen) },
    });
  }
  if (
    expectedDispatchedAt !== undefined &&
    expectedDispatchedAt !== null &&
    row.dispatched_at !== String(expectedDispatchedAt)
  ) {
    throw new DomainError(ERROR_CODE.SESSION_STALE_DISPATCH, {
      message: `agent session ${id} dispatched_at (${row.dispatched_at ?? "null"}) does not match stale fence ${expectedDispatchedAt}`,
      details: { id, expectedDispatchedAt: String(expectedDispatchedAt), actualDispatchedAt: row.dispatched_at ?? null },
    });
  }
  throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
    message: `cannot transition agent session ${id} from ${row.status} to ${targetStatus}`,
    details: {
      id,
      from: row.status,
      to: targetStatus,
      ...(expectedStatuses === null ? {} : { expectedStatuses }),
    },
  });
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createAgentSessionsRepository(db) {
  return {
    /**
     * Register, annotate, or re-dispatch a session row through a single guarded
     * SQL statement (BM-08).
     *
     *   * No row yet -> `INSERT` at `dispatch_gen = 1, dispatched_at = dispatchedAt ?? ts`.
     *   * Terminal (`closed`/`failed`) -> `running` -> guarded CAS `UPDATE` that
     *     atomically bumps `dispatch_gen = dispatch_gen + 1` and stamps `dispatched_at`.
     *   * `running` -> `running` -> guarded CAS `UPDATE` (`WHERE id = ? AND status = 'running'`)
     *     that keeps `dispatch_gen` and `dispatched_at` unchanged.
     *   * `running` -> `closed`/`failed` -> guarded CAS `UPDATE` (`WHERE id = ? AND status = 'running'`).
     *   * `closed` <-> `failed` -> refused with `INVALID_TRANSITION` (mirrored by `tr_sessions_transition`).
     *
     * @param {{taskId: string, seg: string, owner: string, ownerKind: string, sessionId: string, phase?: string|null, pid?: number|null, status?: string, ts: string, goal?: string, meta?: object, telemetry?: Record<string, unknown>, dispatchedAt?: string, expectedStatus?: string|string[], expectedDispatchGen?: number, expectedDispatchedAt?: string}} input
     *   `telemetry` is the flat camelCase DTO `normalizeSessionTelemetry` returns;
     *   an omitted field keeps the recorded value (0013).
     */
    upsertByNaturalKey(input) {
      for (const field of ["taskId", "seg", "owner", "ownerKind", "sessionId"]) {
        if (typeof input[field] !== "string" || input[field].trim() === "") {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: `agent session ${field} is required`,
            details: { field },
          });
        }
      }
      const expectedStatuses = normalizeExpectedStatuses(input.expectedStatus);
      const expectedDispatchGen = input.expectedDispatchGen;
      const expectedDispatchedAt = input.expectedDispatchedAt;
      const hasFence =
        (expectedDispatchGen !== undefined && expectedDispatchGen !== null) ||
        (expectedDispatchedAt !== undefined && expectedDispatchedAt !== null);
      // A re-registration may carry only what changed: fields the caller left
      // out keep their current value instead of being blanked. Matching on
      // `(task_id, seg, owner_kind, owner)` isolates platforms (ADR 0052) and
      // reuses an existing row's id (including rows upgraded from before 0014).
      const current = db
        .prepare("SELECT * FROM agent_sessions WHERE task_id = ? AND seg = ? AND owner_kind = ? AND owner = ?")
        .get(input.taskId, input.seg, input.ownerKind, input.owner);
      const id =
        current !== undefined
          ? current.id
          : deriveSessionId(input.taskId, input.owner, input.seg, input.ownerKind);
      const merged = { ...input };
      if (current !== undefined) {
        for (const field of [
          "ownerKind",
          "sessionId",
          "phase",
          "pid",
          "status",
          "goal",
          "requestedModel",
          "routingRuleId",
          "routingReason",
        ]) {
          if (merged[field] === undefined) merged[field] = current[toColumn(field)];
        }
      }
      input = merged;
      // `goal` is optional: a new session without one stores the empty sentence,
      // and a re-registration that omits it keeps the one already recorded.
      const goal = input.goal === undefined ? "" : String(input.goal).trim();

      // Metadata is opaque to the board but still a JSON object: a caller that
      // sends an array or a scalar has misunderstood the field. A re-registration
      // merges shallowly, so a harness can set one observation without restating
      // the others; an omitted `meta` keeps the recorded object.
      requireSessionMeta(input.meta);
      const currentMeta = current === undefined ? {} : decodeMeta(current.meta_json);
      const meta = input.meta === undefined ? currentMeta : { ...currentMeta, ...input.meta };

      const status = input.status ?? SESSION_STATUS.RUNNING;
      if (![SESSION_STATUS.RUNNING, SESSION_STATUS.CLOSED, SESSION_STATUS.FAILED].includes(status)) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message: `unknown session status ${JSON.stringify(status)}`,
          details: {
            field: "status",
            allowed: [SESSION_STATUS.RUNNING, SESSION_STATUS.CLOSED, SESSION_STATUS.FAILED],
          },
        });
      }
      // 0013 — the telemetry columns are written in the same statement as the
      // identity and `ts`, so the SSE cursor moves once and the drawer's refetch
      // sees the new snapshot (plan §5.3). With no telemetry in the call the
      // columns are not touched at all.
      const withTelemetry = input.telemetry !== undefined;
      const telemetry = withTelemetry ? mergeTelemetry(current, input.telemetry) : null;
      const dispatchedAt = input.dispatchedAt ?? input.ts;

      if (current === undefined) {
        if (hasFence) {
          throw new DomainError(ERROR_CODE.SESSION_STALE_DISPATCH, {
            message: `no existing agent session ${id} matches the expected dispatch generation`,
            details: { id, expectedDispatchGen, expectedDispatchedAt },
          });
        }
        if (expectedStatuses !== null) {
          throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
            message: `no existing agent session ${id} in expected status (${expectedStatuses.join(", ")})`,
            details: { id, expectedStatuses },
          });
        }
        const columns = [
          "id", "task_id", "seg", "owner", "owner_kind", "session_id",
          "phase", "pid", "status", "ts", "goal",
          "requested_model", "routing_rule_id", "routing_reason",
          "meta_json",
          "dispatch_gen", "dispatched_at",
          ...(withTelemetry ? TELEMETRY_COLUMN_NAMES : []),
        ];
        const values = [
          id,
          input.taskId,
          input.seg,
          input.owner,
          input.ownerKind,
          input.sessionId,
          input.phase ?? null,
          input.pid ?? null,
          status,
          input.ts,
          goal,
          input.requestedModel ?? null,
          input.routingRuleId ?? null,
          input.routingReason ?? null,
          JSON.stringify(meta),
          1,
          dispatchedAt,
          ...(withTelemetry ? telemetryBindings(telemetry) : []),
        ];
        try {
          db.prepare(
            `INSERT INTO agent_sessions(${columns.join(", ")})
             VALUES (${columns.map(() => "?").join(", ")})`,
          ).run(...values);
        } catch (err) {
          throw mapSqliteError(err, { op: "agentSessions.upsert", table: "agent_sessions" });
        }
        return agentSessionFromRow(selectSessionById(db, id));
      }

      // Existing row: check transition legality and execute a single guarded SQL CAS UPDATE.
      if (!canTransitionSession(current.status, status)) {
        throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
          message: `cannot transition agent session ${id} from ${current.status} to ${status}`,
          details: { id, from: current.status, to: status },
        });
      }

      const redispatchFromTerminal =
        isTerminalSessionStatus(current.status) && status === SESSION_STATUS.RUNNING;
      const naturalAllowedFrom = redispatchFromTerminal
        ? [SESSION_STATUS.CLOSED, SESSION_STATUS.FAILED]
        : current.status === SESSION_STATUS.RUNNING
          ? [SESSION_STATUS.RUNNING]
          : [status];
      const allowedStatuses =
        expectedStatuses === null
          ? naturalAllowedFrom
          : naturalAllowedFrom.filter((s) => expectedStatuses.includes(s));

      if (allowedStatuses.length === 0) {
        throwCasMiss(db, id, {
          targetStatus: status,
          expectedStatuses,
          expectedDispatchGen,
          expectedDispatchedAt,
        });
      }

      const setClauses = [
        "owner_kind = ?",
        "session_id = ?",
        "phase = ?",
        "pid = ?",
        "status = ?",
        "ts = ?",
        "goal = ?",
        "requested_model = ?",
        "routing_rule_id = ?",
        "routing_reason = ?",
        "meta_json = ?",
      ];
      const setValues = [
        input.ownerKind,
        input.sessionId,
        input.phase ?? null,
        input.pid ?? null,
        status,
        input.ts,
        goal,
        input.requestedModel ?? null,
        input.routingRuleId ?? null,
        input.routingReason ?? null,
        JSON.stringify(meta),
      ];
      if (redispatchFromTerminal) {
        setClauses.push("dispatch_gen = dispatch_gen + 1", "dispatched_at = ?");
        setValues.push(dispatchedAt);
      }
      if (withTelemetry) {
        setClauses.push(...TELEMETRY_COLUMN_NAMES.map((column) => `${column} = ?`));
        setValues.push(...telemetryBindings(telemetry));
      }

      const where = buildCasWhere({
        id,
        allowedStatuses,
        expectedDispatchGen,
        expectedDispatchedAt,
      });

      let info;
      try {
        info = db
          .prepare(`UPDATE agent_sessions SET ${setClauses.join(", ")} WHERE ${where.sql}`)
          .run(...setValues, ...where.params);
      } catch (err) {
        throw mapSqliteError(err, { op: "agentSessions.upsert", table: "agent_sessions" });
      }
      if (Number(info.changes) === 0) {
        throwCasMiss(db, id, {
          targetStatus: status,
          expectedStatuses,
          expectedDispatchGen,
          expectedDispatchedAt,
        });
      }
      return agentSessionFromRow(selectSessionById(db, id));
    },

    /** @param {string} id */
    get(id) {
      return agentSessionFromRow(selectSessionById(db, id));
    },

    /**
     * Close a running row through a single guarded CAS UPDATE (`WHERE id = ? AND status = 'running'`
     * plus optional `dispatch_gen` / `dispatched_at` fence), optionally merging one last telemetry
     * snapshot and one metadata merge.
     *
     * **Close is a merge, never a blank**: a reaper closing a dead row carries no
     * telemetry and the recorded values stay exactly as they were (plan §10). A
     * supplied field replaces; an omitted one keeps. The same rule covers `meta`
     * (TP-0611 — the settle analytics ride the close's meta): a supplied object
     * merges shallowly over the recorded keys, an omitted one leaves them alone.
     *
     * **Idempotent same-terminal close**: closing a row already in the same terminal
     * status (with matching or unspecified generation fence) returns the row untouched;
     * trying to flip `closed <-> failed` raises `INVALID_TRANSITION`, and a mismatched
     * generation fence raises `SESSION_STALE_DISPATCH`.
     *
     * @param {string} id
     * @param {{ts: string, status?: string, meta?: object, telemetry?: Record<string, unknown>, expectedDispatchGen?: number, expectedDispatchedAt?: string}} [options]
     */
    close(id, { ts, status = SESSION_STATUS.CLOSED, meta, telemetry, expectedDispatchGen, expectedDispatchedAt } = {}) {
      if (![SESSION_STATUS.CLOSED, SESSION_STATUS.FAILED].includes(status)) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message: `session close status must be closed or failed, got ${JSON.stringify(status)}`,
          details: { field: "status", allowed: [SESSION_STATUS.CLOSED, SESSION_STATUS.FAILED] },
        });
      }
      const current = db.prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id);
      if (current === undefined) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no agent session ${id}`, details: { id } });
      }
      requireSessionMeta(meta);
      const withMeta = meta !== undefined;
      const mergedMeta = withMeta ? { ...decodeMeta(current.meta_json), ...meta } : null;
      const withTelemetry = telemetry !== undefined;
      const assignments = [
        "status = ?",
        "ts = ?",
        ...(withMeta ? ["meta_json = ?"] : []),
        ...(withTelemetry ? TELEMETRY_COLUMN_NAMES.map((column) => `${column} = ?`) : []),
      ];
      const setValues = [
        status,
        ts,
        ...(withMeta ? [JSON.stringify(mergedMeta)] : []),
        ...(withTelemetry ? telemetryBindings(mergeTelemetry(current, telemetry)) : []),
      ];
      const where = buildCasWhere({
        id,
        allowedStatuses: [SESSION_STATUS.RUNNING],
        expectedDispatchGen,
        expectedDispatchedAt,
      });
      let info;
      try {
        info = db
          .prepare(`UPDATE agent_sessions SET ${assignments.join(", ")} WHERE ${where.sql}`)
          .run(...setValues, ...where.params);
      } catch (err) {
        throw mapSqliteError(err, { op: "agentSessions.close", table: "agent_sessions" });
      }
      if (Number(info.changes) === 0) {
        const after = db.prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id);
        if (after === undefined) {
          throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no agent session ${id}`, details: { id } });
        }
        if (
          (expectedDispatchGen !== undefined &&
            expectedDispatchGen !== null &&
            Number(after.dispatch_gen) !== Number(expectedDispatchGen)) ||
          (expectedDispatchedAt !== undefined &&
            expectedDispatchedAt !== null &&
            after.dispatched_at !== String(expectedDispatchedAt))
        ) {
          throwCasMiss(db, id, {
            targetStatus: status,
            expectedStatuses: [SESSION_STATUS.RUNNING],
            expectedDispatchGen,
            expectedDispatchedAt,
          });
        }
        // Same terminal status with matching (or unspecified) fence is idempotent.
        if (after.status === status) return agentSessionFromRow(selectSessionById(db, id));
        // Opposing terminal status (`closed` vs `failed`) is forbidden.
        throwCasMiss(db, id, {
          targetStatus: status,
          expectedStatuses: [SESSION_STATUS.RUNNING],
          expectedDispatchGen,
          expectedDispatchedAt,
        });
      }
      return agentSessionFromRow(selectSessionById(db, id));
    },

    /**
     * Close the session named by its natural key, or raise `NOT_FOUND`.
     *
     * When `ownerKind` is supplied, matches the exact `(task_id, seg, owner_kind,
     * owner)` row (ADR 0052). When omitted (legacy callers), prefers a `running`
     * row for `(task_id, seg, owner)` and then the most recent row.
     *
     * @param {string} taskId @param {string} seg @param {string} owner
     * @param {{ownerKind?: string|null, ts: string, status?: string, meta?: object, telemetry?: Record<string, unknown>, expectedDispatchGen?: number, expectedDispatchedAt?: string}} options
     */
    closeByNaturalKey(
      taskId,
      seg,
      owner,
      { ownerKind, ts, status = SESSION_STATUS.CLOSED, meta, telemetry, expectedDispatchGen, expectedDispatchedAt } = {},
    ) {
      const hasKind = typeof ownerKind === "string" && ownerKind.trim() !== "";
      const row = hasKind
        ? db
            .prepare("SELECT id FROM agent_sessions WHERE task_id = ? AND seg = ? AND owner_kind = ? AND owner = ?")
            .get(taskId, seg, ownerKind.trim(), owner)
        : db
            .prepare(
              `SELECT id FROM agent_sessions
               WHERE task_id = ? AND seg = ? AND owner = ?
               ORDER BY (status = '${SESSION_STATUS.RUNNING}') DESC, ts DESC
               LIMIT 1`,
            )
            .get(taskId, seg, owner);
      if (row === undefined) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, {
          message: hasKind
            ? `no agent session for ${taskId}/${seg}/${ownerKind.trim()}/${owner}`
            : `no agent session for ${taskId}/${seg}/${owner}`,
          details: { taskId, seg, owner, ...(hasKind ? { ownerKind: ownerKind.trim() } : {}) },
        });
      }
      return this.close(row.id, { ts, status, meta, telemetry, expectedDispatchGen, expectedDispatchedAt });
    },

    /** @param {string} taskId */
    listByTask(taskId) {
      return db
        .prepare(`${SELECT_SESSION_WITH_TASK} WHERE s.task_id = ? ORDER BY s.ts ASC`)
        .all(taskId)
        .map(agentSessionFromRow);
    },

    /**
     * The `running` rows for a batch of cards — the board list's one read for
     * `live_session`. A single-card read filters `listByTask` instead; the batch
     * exists because the list is the hot path (one query, never one per card).
     *
     * @param {string[]} taskIds
     */
    listRunningByTasks(taskIds) {
      const ids = (Array.isArray(taskIds) ? taskIds : []).filter(
        (id) => typeof id === "string" && id !== "",
      );
      if (ids.length === 0) return [];
      const placeholders = ids.map(() => "?").join(", ");
      return db
        .prepare(
          `${SELECT_SESSION_WITH_TASK}
           WHERE s.status = 'running' AND s.task_id IN (${placeholders})
           ORDER BY s.ts ASC`,
        )
        .all(...ids)
        .map(agentSessionFromRow);
    },

    /**
     * Every `running` row, oldest first — the board's dead-row reaper reads this
     * and closes the ones whose process is gone. Unlike `list` it is not paged:
     * a reaper that silently skipped the rows past a page would leave exactly
     * the stale rows it exists to collect.
     */
    listRunning() {
      return db
        .prepare(`${SELECT_SESSION_WITH_TASK} WHERE s.status = 'running' ORDER BY s.ts ASC`)
        .all()
        .map(agentSessionFromRow);
    },

    /**
     * Sessions across cards, newest first — the global read. Filters are exact
     * matches; `limit` defaults to 200 (a non-positive value is treated as the
     * default, because SQLite reads a negative LIMIT as "no limit").
     *
     * @param {{owner?: string, ownerKind?: string, status?: string, limit?: number}} [filter]
     */
    list(filter = {}) {
      const clauses = [];
      const values = [];
      if (typeof filter.owner === "string" && filter.owner !== "") {
        clauses.push("s.owner = ?");
        values.push(filter.owner);
      }
      if (typeof filter.ownerKind === "string" && filter.ownerKind !== "") {
        clauses.push("s.owner_kind = ?");
        values.push(filter.ownerKind);
      }
      if (typeof filter.status === "string" && filter.status !== "") {
        clauses.push("s.status = ?");
        values.push(filter.status);
      }
      const limit = Number.isInteger(filter.limit) && filter.limit > 0 ? filter.limit : 200;
      const sql = `${SELECT_SESSION_WITH_TASK}
                   ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
                   ORDER BY s.ts DESC
                   LIMIT ?`;
      return db.prepare(sql).all(...values, limit).map(agentSessionFromRow);
    },

    /**
     * The session for a `(task, seg, owner[, ownerKind])` natural key, if any.
     * @param {string} taskId @param {string} seg @param {string} owner
     * @param {string|null|undefined} [ownerKind]
     */
    find(taskId, seg, owner, ownerKind) {
      const hasKind = typeof ownerKind === "string" && ownerKind.trim() !== "";
      return agentSessionFromRow(
        hasKind
          ? db
              .prepare(`${SELECT_SESSION_WITH_TASK} WHERE s.task_id = ? AND s.seg = ? AND s.owner_kind = ? AND s.owner = ?`)
              .get(taskId, seg, ownerKind.trim(), owner)
          : db
              .prepare(`${SELECT_SESSION_WITH_TASK} WHERE s.task_id = ? AND s.seg = ? AND s.owner = ? ORDER BY s.ts DESC LIMIT 1`)
              .get(taskId, seg, owner),
      );
    },

    /**
     * TP-0612 — 7d session observability summary grouped by `(role, owner_kind)`.
     *
     * Single source of truth for the aggregation formula across the product:
     * SQL/JSON1 over `agent_sessions.meta_json` (the settle analytics written by
     * TP-0611). Every numeric field is parsed with `json_valid` + `json_type`
     * guards so missing, blank or malformed values stay `NULL` (em-dash
     * semantics: never coerced to `0`).
     *
     * Percentiles (`duration_p50_ms` / `duration_p90_ms`) use the discrete
     * nearest-rank formula (`PERCENTILE_DISC`: 1-based rank = `ceil(p * N)` =
     * `(cnt * P + 99) / 100`) over non-null in-window settled durations.
     *
     * Running rows (`status = SESSION_STATUS.RUNNING`) attach their live card
     * references via `runningTasks` and update `lastActiveAt`, but do not count
     * as settled turns (protecting re-registered round-2 rows whose `meta_json`
     * still carries round 1's settle keys).
     *
     * @param {{since: string, until: string}} range inclusive ISO-8601 UTC window `[since, until]`
     * @returns {Array<{
     *   role: string,
     *   ownerKind: string,
     *   turns: number,
     *   outcomes: {completed: number, failed: number, interrupted: number},
     *   durationMs: {p50: number|null, p90: number|null},
     *   costUsd: number|null,
     *   lastActiveAt: string,
     *   runningTasks: Array<{taskId: string, identifier: string, title: string, sessionId: string, seg: string, ts: string}>
     * }>}
     */
    summarize({ since, until }) {
      const rows = db
        .prepare(
          `WITH bounds AS (
             SELECT
               unixepoch(?, 'subsec') AS since_epoch,
               unixepoch(?, 'subsec') AS until_epoch,
               ? AS running_status,
               ? AS outcome_completed,
               ? AS outcome_failed,
               ? AS outcome_interrupted
           ),
           scoped AS (
             SELECT
               s.id,
               s.owner_kind,
               s.status,
               s.ts,
               unixepoch(s.ts, 'subsec') AS ts_epoch,
               CASE
                 WHEN s.status != b.running_status
                  AND unixepoch(s.ts, 'subsec') IS NOT NULL
                  AND unixepoch(s.ts, 'subsec') >= b.since_epoch
                  AND unixepoch(s.ts, 'subsec') <= b.until_epoch
                 THEN 1 ELSE 0
               END AS is_settled,
               CASE
                 WHEN json_valid(s.meta_json)
                 THEN NULLIF(TRIM(CAST(json_extract(s.meta_json, '$.role') AS TEXT)), '')
               END AS meta_role,
               TRIM(s.owner) AS owner_trimmed,
               CASE
                 WHEN json_valid(s.meta_json) AND json_type(s.meta_json, '$.outcome') = 'text'
                 THEN json_extract(s.meta_json, '$.outcome')
               END AS outcome_raw,
               CASE
                 WHEN json_valid(s.meta_json) THEN json_type(s.meta_json, '$.duration_ms')
               END AS dur_type,
               CASE
                 WHEN json_valid(s.meta_json) THEN json_extract(s.meta_json, '$.duration_ms')
               END AS dur_raw,
               CASE
                 WHEN json_valid(s.meta_json) THEN json_type(s.meta_json, '$.cost_usd')
               END AS cost_type,
               CASE
                 WHEN json_valid(s.meta_json) THEN json_extract(s.meta_json, '$.cost_usd')
               END AS cost_raw
             FROM agent_sessions s
             CROSS JOIN bounds b
             WHERE (
               unixepoch(s.ts, 'subsec') IS NOT NULL
               AND unixepoch(s.ts, 'subsec') >= b.since_epoch
               AND unixepoch(s.ts, 'subsec') <= b.until_epoch
             ) OR s.status = b.running_status
           ),
           parsed AS (
             SELECT
               id,
               LOWER(COALESCE(meta_role, owner_trimmed)) AS role_key,
               COALESCE(meta_role, owner_trimmed) AS role_display,
               CASE WHEN meta_role IS NOT NULL THEN 1 ELSE 0 END AS has_meta_role,
               owner_kind,
               ts,
               ts_epoch,
               CASE WHEN is_settled = 1 THEN outcome_raw END AS outcome,
               CASE
                 WHEN is_settled = 1 AND dur_type IN ('integer', 'real') AND dur_raw >= 0 AND dur_raw < 1e300
                 THEN CAST(ROUND(dur_raw) AS INTEGER)
                 WHEN is_settled = 1 AND dur_type = 'text'
                  AND json_valid(TRIM(dur_raw))
                  AND json_type(TRIM(dur_raw)) IN ('integer', 'real')
                  AND CAST(TRIM(dur_raw) AS REAL) >= 0
                  AND CAST(TRIM(dur_raw) AS REAL) < 1e300
                 THEN CAST(ROUND(CAST(TRIM(dur_raw) AS REAL)) AS INTEGER)
                 ELSE NULL
               END AS duration_ms,
               CASE
                 WHEN is_settled = 1 AND cost_type IN ('integer', 'real') AND cost_raw >= 0 AND cost_raw < 1e300
                 THEN CAST(cost_raw AS REAL)
                 WHEN is_settled = 1 AND cost_type = 'text'
                  AND json_valid(TRIM(cost_raw))
                  AND json_type(TRIM(cost_raw)) IN ('integer', 'real')
                  AND CAST(TRIM(cost_raw) AS REAL) >= 0
                  AND CAST(TRIM(cost_raw) AS REAL) < 1e300
                 THEN CAST(TRIM(cost_raw) AS REAL)
                 ELSE NULL
               END AS cost_usd
             FROM scoped
             WHERE COALESCE(meta_role, owner_trimmed) != ''
           ),
           role_names AS (
             SELECT
               role_key,
               owner_kind,
               role_display,
               ROW_NUMBER() OVER (
                 PARTITION BY role_key, owner_kind
                 ORDER BY has_meta_role DESC, COALESCE(ts_epoch, -1e18) DESC, id DESC
               ) AS rn
             FROM parsed
           ),
           latest_active AS (
             SELECT
               role_key,
               owner_kind,
               ts AS last_active_at,
               ROW_NUMBER() OVER (
                 PARTITION BY role_key, owner_kind
                 ORDER BY COALESCE(ts_epoch, -1e18) DESC, ts DESC, id DESC
               ) AS rn
             FROM parsed
           ),
           durations AS (
             SELECT
               role_key,
               owner_kind,
               duration_ms,
               ROW_NUMBER() OVER (
                 PARTITION BY role_key, owner_kind
                 ORDER BY duration_ms ASC
               ) AS rn,
               COUNT(*) OVER (
                 PARTITION BY role_key, owner_kind
               ) AS cnt
             FROM parsed
             WHERE duration_ms IS NOT NULL
           ),
           percentiles AS (
             SELECT
               role_key,
               owner_kind,
               MAX(CASE WHEN rn = (cnt * 50 + 99) / 100 THEN duration_ms END) AS duration_p50_ms,
               MAX(CASE WHEN rn = (cnt * 90 + 99) / 100 THEN duration_ms END) AS duration_p90_ms
             FROM durations
             GROUP BY role_key, owner_kind
           ),
           agg AS (
             SELECT
               p.role_key,
               p.owner_kind,
               SUM(CASE WHEN p.outcome IN (b.outcome_completed, b.outcome_failed, b.outcome_interrupted) THEN 1 ELSE 0 END) AS turns,
               SUM(CASE WHEN p.outcome = b.outcome_completed THEN 1 ELSE 0 END) AS completed,
               SUM(CASE WHEN p.outcome = b.outcome_failed THEN 1 ELSE 0 END) AS failed,
               SUM(CASE WHEN p.outcome = b.outcome_interrupted THEN 1 ELSE 0 END) AS interrupted,
               ROUND(SUM(p.cost_usd), 10) AS cost_usd
             FROM parsed p
             CROSS JOIN bounds b
             GROUP BY p.role_key, p.owner_kind
           )
           SELECT
             a.role_key,
             rn.role_display AS role,
             a.owner_kind,
             a.turns,
             a.completed,
             a.failed,
             a.interrupted,
             p.duration_p50_ms,
             p.duration_p90_ms,
             a.cost_usd,
             la.last_active_at
           FROM agg a
           JOIN role_names rn ON rn.role_key = a.role_key AND rn.owner_kind = a.owner_kind AND rn.rn = 1
           JOIN latest_active la ON la.role_key = a.role_key AND la.owner_kind = a.owner_kind AND la.rn = 1
           LEFT JOIN percentiles p ON p.role_key = a.role_key AND p.owner_kind = a.owner_kind
           ORDER BY a.role_key ASC, a.owner_kind ASC`,
        )
        .all(
          since,
          until,
          SESSION_STATUS.RUNNING,
          TURN_OUTCOME.COMPLETED,
          TURN_OUTCOME.FAILED,
          TURN_OUTCOME.INTERRUPTED,
        );

      const runningRows = db
        .prepare(
          `SELECT
             LOWER(COALESCE(
               CASE
                 WHEN json_valid(s.meta_json)
                 THEN NULLIF(TRIM(CAST(json_extract(s.meta_json, '$.role') AS TEXT)), '')
               END,
               TRIM(s.owner)
             )) AS role_key,
             s.owner_kind,
             s.task_id,
             t.identifier,
             t.title,
             s.session_id,
             s.seg,
             s.ts
           FROM agent_sessions s
           JOIN tasks t ON t.id = s.task_id
           WHERE s.status = ?
           ORDER BY COALESCE(unixepoch(s.ts, 'subsec'), -1e18) DESC, t.identifier ASC, s.id ASC`,
        )
        .all(SESSION_STATUS.RUNNING);

      /** @type {Map<string, object[]>} */
      const runningByKey = new Map();
      for (const row of runningRows) {
        const key = `${row.role_key}\0${row.owner_kind}`;
        const list = runningByKey.get(key) ?? [];
        list.push({
          taskId: row.task_id,
          identifier: row.identifier,
          title: row.title,
          sessionId: row.session_id,
          seg: row.seg,
          ts: row.ts,
        });
        runningByKey.set(key, list);
      }

      return rows.map((row) => ({
        role: row.role,
        ownerKind: row.owner_kind,
        turns: Number(row.turns ?? 0),
        outcomes: {
          completed: Number(row.completed ?? 0),
          failed: Number(row.failed ?? 0),
          interrupted: Number(row.interrupted ?? 0),
        },
        durationMs: {
          p50: row.duration_p50_ms === null || row.duration_p50_ms === undefined ? null : Number(row.duration_p50_ms),
          p90: row.duration_p90_ms === null || row.duration_p90_ms === undefined ? null : Number(row.duration_p90_ms),
        },
        costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
        lastActiveAt: row.last_active_at ?? null,
        runningTasks: runningByKey.get(`${row.role_key}\0${row.owner_kind}`) ?? [],
      }));
    },
  };
}
