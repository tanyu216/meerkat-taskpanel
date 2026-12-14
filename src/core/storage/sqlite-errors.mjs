/**
 * SQLite failure → `DomainError`.
 *
 * The DB is where the invariants are *machine-guaranteed* (ARCHITECTURE §4.2),
 * so every one of those guarantees surfaces to callers as the same reason code
 * the JS side would use. Two families:
 *
 *   1. `RAISE(ABORT,'CODE')` — `errcode` 1811, the message *is* the code.
 *   2. constraint failures — `CHECK` / `UNIQUE` / `NOT NULL` / `FOREIGN KEY`,
 *      whose messages name the offending columns; the map below turns those
 *      into codes (a `UNIQUE` on `task_relations.target_task_id` is a
 *      `SINGLE_PARENT_VIOLATION`, not a generic "constraint failed").
 *
 * Two availability families sit beside them: lock contention (`SQLITE_BUSY` /
 * `SQLITE_LOCKED` → `DB_BUSY`) and an unusable file (`SQLITE_FULL` /
 * `SQLITE_IOERR` / `SQLITE_CANTOPEN` → `DB_UNAVAILABLE`). Both are 503-class
 * service faults; before this, the second fell through to a 400
 * `VALIDATION_FAILED`, telling the caller its input was wrong when the board
 * could not work.
 *
 * Everything is re-messaged through `redactText` so a token can never ride out
 * on a SQL error string.
 *
 * **The message is never the engine's** (T-20261014-152924). A caller gets the
 * sentence its reason code carries; the engine's own words — including the
 * constraint expression, which is a schema detail a reader of the board has no
 * use for — are kept on the error's `details` (`details.sqlite.message`, plus
 * the parsed `check`/`columns`) for the server-side log surface. That is what
 * stops `CHECK constraint failed: claimed_by IS NULL OR status <> 'backlog'`
 * from reaching a screen; `shared/errors.mjs#safeMessage` enforces the same rule
 * for any caller that builds a `DomainError` of its own.
 */

import { DB_RAISE_CODES, DomainError, ERROR_CODE, isDomainError } from "../../foundation/errors.mjs";
import { redactText } from "../../foundation/redact.mjs";

/** SQLite extended result codes we care about. */
export const SQLITE_ERRCODE = Object.freeze({
  // `SQLITE_BUSY` (5): the write lock is held elsewhere and `busy_timeout` ran
  // out. `SQLITE_LOCKED` (6) is the same *class* of answer — "the database is
  // not available right now, the write did not happen" — so it maps the same
  // way. Both are contention, never a caller error (R2).
  BUSY: 5,
  LOCKED: 6,
  // The engine cannot use its file at all. These are **primary** codes; the
  // extended result code keeps the primary in its low byte, so the map below
  // tests `errcode & 0xff`. A service fault (503), never a caller error.
  IOERR: 10,
  FULL: 13,
  CANTOPEN: 14,
  CHECK: 275,
  FOREIGNKEY: 787,
  NOTNULL: 1299,
  PRIMARYKEY: 1555,
  TRIGGER: 1811,
  UNIQUE: 2067,
});

/** The two lock-contention codes, as a set the retry loop can ask about. */
export const SQLITE_BUSY_ERRCODES = new Set([SQLITE_ERRCODE.BUSY, SQLITE_ERRCODE.LOCKED]);

/**
 * The primary codes that mean "the database cannot be used": an I/O failure, a
 * full disk, or a file that cannot be opened. Matched against `errcode & 0xff`
 * so every extended variant (`SQLITE_IOERR_READ`, `SQLITE_FULL`, …) is covered.
 */
export const SQLITE_UNAVAILABLE_PRIMARY_CODES = new Set([
  SQLITE_ERRCODE.IOERR,
  SQLITE_ERRCODE.FULL,
  SQLITE_ERRCODE.CANTOPEN,
]);

/** Codes a trigger is allowed to raise (mirrors `DB_RAISE_CODES`). */
export const RAISED_CODES = new Set(DB_RAISE_CODES);

/**
 * Unique-key column sets → reason code.
 *
 * Declared as an array (not a map keyed by hand) because SQLite prints the
 * columns in index order, which is not always alphabetical — `UNIQUE(task_id,
 * round)` prints as `task_reports.task_id, task_reports.round`, while the
 * lookup sorts. Deriving the key with the same sort as `uniqueColumnsFrom`
 * removes a whole class of silent mis-mapping.
 */
export const UNIQUE_KEY_CODES = Object.freeze([
  { columns: ["task_relations.target_task_id"], code: ERROR_CODE.SINGLE_PARENT_VIOLATION },
  {
    columns: [
      "task_relations.relation_type",
      "task_relations.source_task_id",
      "task_relations.target_task_id",
    ],
    code: ERROR_CODE.RELATION_DUPLICATE,
  },
  { columns: ["tasks.project_id", "tasks.identifier"], code: ERROR_CODE.IDENTIFIER_CONFLICT },
  { columns: ["tasks.project_id", "tasks.source_path"], code: ERROR_CODE.ID_CONFLICT },
  // The partial idempotency index (`ux_tasks_idem_active`, 0009): a loss here
  // means another create committed the same key first, not that the input was
  // malformed — see `commands/tasks.mjs#createTask`, which converges onto the
  // existing row instead of surfacing this code.
  { columns: ["tasks.idem"], code: ERROR_CODE.IDEM_EXISTS },
  // 0007's partial index `ux_intake_idem`: a second submit of the same client
  // key resolves to the request that already landed.
  { columns: ["intake_requests.project_id", "intake_requests.idem"], code: ERROR_CODE.IDEM_EXISTS },
  { columns: ["comments.task_id", "comments.source_seq"], code: ERROR_CODE.COMMENT_DUPLICATE },
  {
    columns: ["agent_sessions.task_id", "agent_sessions.seg", "agent_sessions.owner_kind", "agent_sessions.owner"],
    code: ERROR_CODE.SESSION_DUPLICATE,
  },
  // 0014's partial index `ux_sessions_one_inflight` prints only its keyed column,
  // so `agent_sessions.task_id` alone names this table's per-card in-flight guard.
  // It is a different refusal from `SESSION_DUPLICATE` (the natural key above):
  // one says "this lane's row already exists", the other "another run is in
  // flight on this card".
  { columns: ["agent_sessions.task_id"], code: ERROR_CODE.SESSION_IN_FLIGHT },
  { columns: ["task_reports.task_id", "task_reports.round"], code: ERROR_CODE.REPORT_ROUND_MISMATCH },
  // 0019: one actor table, keyed by `UNIQUE(normalized_name)` — the old two-column
  // keys (`normalized_name, kind`) are gone with the tables.
  { columns: ["actors.normalized_name"], code: ERROR_CODE.DICTIONARY_CONFLICT },
  { columns: ["labels.project_id", "labels.norm"], code: ERROR_CODE.LABEL_CONFLICT },
  { columns: ["projects.id"], code: ERROR_CODE.ID_CONFLICT },
  { columns: ["tasks.id"], code: ERROR_CODE.ID_CONFLICT },
  { columns: ["comments.id"], code: ERROR_CODE.ID_CONFLICT },
  { columns: ["actors.id"], code: ERROR_CODE.ID_CONFLICT },
  { columns: ["labels.id"], code: ERROR_CODE.ID_CONFLICT },
  { columns: ["agent_sessions.id"], code: ERROR_CODE.ID_CONFLICT },
  {
    columns: ["run_supplements.session_id", "run_supplements.dispatch_gen", "run_supplements.idem"],
    code: ERROR_CODE.IDEM_EXISTS,
  },
  {
    columns: ["run_supplements.session_id", "run_supplements.dispatch_gen", "run_supplements.seq"],
    code: ERROR_CODE.ID_CONFLICT,
  },
  { columns: ["run_supplements.id"], code: ERROR_CODE.ID_CONFLICT },
  { columns: ["attachments.id"], code: ERROR_CODE.ID_CONFLICT },
]);

/** @param {string[]} columns */
export function uniqueKey(columns) {
  return [...columns].sort().join(", ");
}

/** `"sorted, column, list"` → reason code. */
export const UNIQUE_COLUMNS_TO_CODE = Object.freeze(
  Object.fromEntries(UNIQUE_KEY_CODES.map((entry) => [uniqueKey(entry.columns), entry.code])),
);

/** `CHECK constraint failed: <text>` → reason code, by substring. */
export const CHECK_TEXT_TO_CODE = Object.freeze([
  { match: "source_task_id <> target_task_id", code: ERROR_CODE.SELF_REFERENCE },
  { match: "relation_type <> 'related'", code: ERROR_CODE.RELATION_DIRECTION_INVALID },
  // T-20261014-152924 — the `tasks` row's own "a backlog card is never claimed"
  // CHECK. The service now releases the claim as part of the move that leaves
  // the work cycle (`domain/status.mjs#CLAIM_HOLDING_STATUSES`), so this entry is
  // **defensive**: it maps a state that only a foreign writer can produce (a
  // hand-written row, a historical import) to a code that names itself, instead of
  // falling through to a generic `VALIDATION_FAILED`.
  { match: "claimed_by IS NULL OR status <> 'backlog'", code: ERROR_CODE.CLAIM_ON_BACKLOG },
]);

/** @param {unknown} err */
export function isSqliteError(err) {
  return (
    typeof err === "object" &&
    err !== null &&
    typeof err.message === "string" &&
    typeof err.errcode === "number"
  );
}

/**
 * Pull `a.b, c.d` out of `UNIQUE constraint failed: a.b, c.d`.
 * @param {string} message
 * @returns {string[]}
 */
export function uniqueColumnsFrom(message) {
  const marker = "UNIQUE constraint failed:";
  const at = message.indexOf(marker);
  if (at === -1) return [];
  return message
    .slice(at + marker.length)
    .split(",")
    .map((part) => part.trim().split(/\s+/)[0])
    .filter((part) => part.length > 0)
    .sort();
}

/** @param {string} message */
export function checkTextFrom(message) {
  const marker = "CHECK constraint failed:";
  const at = message.indexOf(marker);
  return at === -1 ? "" : message.slice(at + marker.length).trim();
}

/** @param {string} message */
export function notNullColumnsFrom(message) {
  const marker = "NOT NULL constraint failed:";
  const at = message.indexOf(marker);
  if (at === -1) return [];
  return message
    .slice(at + marker.length)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Map any SQLite failure onto a `DomainError`. A `DomainError` passes through
 * untouched, so callers can wrap unconditionally.
 *
 * @param {unknown} err
 * @param {{op?: string, table?: string}} [context]
 * @returns {DomainError}
 */
export function mapSqliteError(err, context = {}) {
  if (isDomainError(err)) return /** @type {DomainError} */ (err);
  if (!isSqliteError(err)) {
    return new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: redactText(err instanceof Error ? err.message : String(err)),
      details: { ...context },
      cause: err,
    });
  }

  const message = redactText(err.message);
  const errcode = err.errcode;
  const details = { ...context, sqlite: { errcode, message } };

  if (SQLITE_BUSY_ERRCODES.has(errcode)) {
    // Contention, not a defect: the transaction rolled back and changed
    // nothing, so the write may be repeated. Callers retry within a bounded
    // budget (`unit-of-work.mjs`); past it, this is what they report — a 503
    // with a `Retry-After`, never the 500 a `VALIDATION_FAILED` used to be.
    return new DomainError(ERROR_CODE.DB_BUSY, {
      message: "the database is locked by another writer; the write was not applied",
      details,
      cause: err,
    });
  }

  if (SQLITE_UNAVAILABLE_PRIMARY_CODES.has(errcode & 0xff)) {
    // The engine cannot use its file: a full disk, an I/O failure, or a file it
    // cannot open. This used to fall through to `VALIDATION_FAILED` (400), which
    // told the caller its input was wrong when the board was the one that could
    // not work. Contention (`DB_BUSY`, checked above) is the *retryable* sibling;
    // this one is also a 503, but it needs the operator, not a retry clock.
    return new DomainError(ERROR_CODE.DB_UNAVAILABLE, {
      message: "the database is unavailable; the write was not applied",
      details,
      cause: err,
    });
  }

  if (errcode === SQLITE_ERRCODE.TRIGGER) {
    // RAISE(ABORT,'CODE') — the message is the reason code.
    if (RAISED_CODES.has(message)) {
      return new DomainError(message, { details, message: raiseMessage(message, context), cause: err });
    }
    // An unmapped RAISE is still engine-side text: the code answers the caller,
    // the raw string is kept in `details` for the log surface (③).
    return new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      details: { ...details, unmappedRaise: message },
      cause: err,
    });
  }

  if (errcode === SQLITE_ERRCODE.UNIQUE || errcode === SQLITE_ERRCODE.PRIMARYKEY) {
    const columns = uniqueColumnsFrom(message);
    const code = UNIQUE_COLUMNS_TO_CODE[uniqueKey(columns)];
    if (code !== undefined) {
      return new DomainError(code, { details: { ...details, columns }, cause: err });
    }
    return new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      details: { ...details, columns, unmappedUnique: true },
      cause: err,
    });
  }

  if (errcode === SQLITE_ERRCODE.CHECK) {
    const check = checkTextFrom(message);
    const hit = CHECK_TEXT_TO_CODE.find((entry) => check.includes(entry.match));
    if (hit !== undefined) {
      return new DomainError(hit.code, { details: { ...details, check }, cause: err });
    }
    return new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      details: { ...details, check },
      cause: err,
    });
  }

  if (errcode === SQLITE_ERRCODE.FOREIGNKEY) {
    return new DomainError(ERROR_CODE.NOT_FOUND, {
      message: "referenced row does not exist",
      details,
      cause: err,
    });
  }

  if (errcode === SQLITE_ERRCODE.NOTNULL) {
    return new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      details: { ...details, columns: notNullColumnsFrom(message) },
      cause: err,
    });
  }

  // Anything else the engine raised is *its* vocabulary, and `message` is only
  // ever the reason-code sentence: callers read `details.sqlite.message` (the
  // log surface) if they need the engine's own words. `safeMessage` at
  // construction would swap a matching string anyway; not passing one makes the
  // intent explicit rather than relying on the guard.
  return new DomainError(ERROR_CODE.VALIDATION_FAILED, { details, cause: err });
}

/**
 * A human sentence for a raised reason code, so a caller reading logs learns
 * something the code name alone does not say.
 * @param {string} code
 * @param {{op?: string, table?: string}} context
 */
function raiseMessage(code, context) {
  const where = context.op === undefined ? "" : ` during ${context.op}`;
  return `database rejected the write${where}: ${code}`;
}
