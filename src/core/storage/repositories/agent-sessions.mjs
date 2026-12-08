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
  TELEMETRY_FIELDS,
  TELEMETRY_RESET_FIELDS,
  asTelemetryList,
  decodeTelemetryList,
} from "../../domain/session-telemetry.mjs";
import { SESSION_STATUS } from "../../../foundation/board-vocabulary.mjs";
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
  meta_json: "meta",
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

/** @param {object} row */
export function agentSessionFromRow(row) {
  if (row === null || row === undefined) return null;
  const out = {};
  for (const [column, field] of Object.entries(CAMEL)) {
    out[field] = row[column] === undefined ? null : row[column];
  }
  // `meta_json` is TEXT; the DTO carries the decoded object, never the string.
  out.meta = decodeMeta(row.meta_json);
  // 0013 — the telemetry columns are part of the same record. The two lists are
  // TEXT-encoded arrays and read back as arrays, like `meta` reads back as an
  // object; the scalars pass through (NULL stays NULL, never 0).
  Object.assign(out, telemetryFromRow(row));
  return out;
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createAgentSessionsRepository(db) {
  return {
    /**
     * @param {{taskId: string, seg: string, owner: string, ownerKind: string, sessionId: string, phase?: string|null, pid?: number|null, status?: string, ts: string, goal?: string, meta?: object, telemetry?: Record<string, unknown>}} input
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
        for (const field of ["ownerKind", "sessionId", "phase", "pid", "status", "goal"]) {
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
      const columns = [
        "id", "task_id", "seg", "owner", "owner_kind", "session_id",
        "phase", "pid", "status", "ts", "goal", "meta_json",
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
        JSON.stringify(meta),
        ...(withTelemetry ? telemetryBindings(telemetry) : []),
      ];
      try {
        db.prepare(
          `INSERT INTO agent_sessions(${columns.join(", ")})
           VALUES (${columns.map(() => "?").join(", ")})
           ON CONFLICT(task_id, seg, owner_kind, owner) DO UPDATE SET
             ${columns.filter((column) => column !== "id").map((column) => `${column} = excluded.${column}`).join(",\n             ")}`,
        ).run(...values);
      } catch (err) {
        throw mapSqliteError(err, { op: "agentSessions.upsert", table: "agent_sessions" });
      }
      return agentSessionFromRow(
        db
          .prepare("SELECT * FROM agent_sessions WHERE task_id = ? AND seg = ? AND owner_kind = ? AND owner = ?")
          .get(input.taskId, input.seg, input.ownerKind, input.owner),
      );
    },

    /** @param {string} id */
    get(id) {
      return agentSessionFromRow(db.prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id));
    },

    /**
     * Close a row, optionally merging one last telemetry snapshot and one
     * metadata merge.
     *
     * **Close is a merge, never a blank**: a reaper closing a dead row carries no
     * telemetry and the recorded values stay exactly as they were (plan §10). A
     * supplied field replaces; an omitted one keeps. The same rule covers `meta`
     * (TP-0611 — the settle analytics ride the close's meta): a supplied object
     * merges shallowly over the recorded keys, an omitted one leaves them alone.
     *
     * @param {string} id
     * @param {{ts: string, status?: string, meta?: object, telemetry?: Record<string, unknown>}} [options]
     */
    close(id, { ts, status = SESSION_STATUS.CLOSED, meta, telemetry } = {}) {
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
      const values = [
        status,
        ts,
        ...(withMeta ? [JSON.stringify(mergedMeta)] : []),
        ...(withTelemetry ? telemetryBindings(mergeTelemetry(current, telemetry)) : []),
        id,
      ];
      db.prepare(`UPDATE agent_sessions SET ${assignments.join(", ")} WHERE id = ?`).run(...values);
      return agentSessionFromRow(db.prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id));
    },

    /**
     * Close the session named by its natural key, or raise `NOT_FOUND`.
     *
     * When `ownerKind` is supplied, matches the exact `(task_id, seg, owner_kind,
     * owner)` row (ADR 0052). When omitted (legacy callers), prefers a `running`
     * row for `(task_id, seg, owner)` and then the most recent row.
     *
     * @param {string} taskId @param {string} seg @param {string} owner
     * @param {{ownerKind?: string|null, ts: string, status?: string, meta?: object, telemetry?: Record<string, unknown>}} options
     */
    closeByNaturalKey(taskId, seg, owner, { ownerKind, ts, status = SESSION_STATUS.CLOSED, meta, telemetry } = {}) {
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
      return this.close(row.id, { ts, status, meta, telemetry });
    },

    /** @param {string} taskId */
    listByTask(taskId) {
      return db
        .prepare("SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY ts ASC")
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
          `SELECT * FROM agent_sessions
           WHERE status = 'running' AND task_id IN (${placeholders})
           ORDER BY ts ASC`,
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
        .prepare("SELECT * FROM agent_sessions WHERE status = 'running' ORDER BY ts ASC")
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
        clauses.push("owner = ?");
        values.push(filter.owner);
      }
      if (typeof filter.ownerKind === "string" && filter.ownerKind !== "") {
        clauses.push("owner_kind = ?");
        values.push(filter.ownerKind);
      }
      if (typeof filter.status === "string" && filter.status !== "") {
        clauses.push("status = ?");
        values.push(filter.status);
      }
      const limit = Number.isInteger(filter.limit) && filter.limit > 0 ? filter.limit : 200;
      const sql = `SELECT * FROM agent_sessions
                   ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
                   ORDER BY ts DESC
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
              .prepare("SELECT * FROM agent_sessions WHERE task_id = ? AND seg = ? AND owner_kind = ? AND owner = ?")
              .get(taskId, seg, ownerKind.trim(), owner)
          : db
              .prepare("SELECT * FROM agent_sessions WHERE task_id = ? AND seg = ? AND owner = ? ORDER BY ts DESC LIMIT 1")
              .get(taskId, seg, owner),
      );
    },
  };
}
