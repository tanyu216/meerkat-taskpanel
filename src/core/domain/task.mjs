/**
 * The Task DTO and its validation.
 *
 * Naming rule for the whole codebase: the domain speaks camelCase
 * (`projectId`), SQL speaks snake_case (`project_id`). `taskFromRow` /
 * `taskToRow` are the only two places that translate, so a column rename is a
 * one-line change and never leaks into command code.
 *
 * Pure: no `node:` specifiers, no clock — callers pass `now`.
 */

import { ARCHIVE_AFTER_DAYS, HEARTBEAT_FRESH_MS, IDENTIFIER_PATTERN, LABEL_MAX_LEN } from "../../foundation/constants.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { identifierPrefix } from "../../foundation/ids.mjs";
import {
  AWAITING_REASONS,
  HUMAN_KIND,
  STATUS,
  STATUSES,
  TASK_KIND,
  TASK_KINDS,
  UPDATABLE_KINDS,
  isActorKind,
} from "./enums.mjs";
import { ACCEPTANCE_MODE } from "./acceptance-mode.mjs";
import { acceptanceFromJson } from "./acceptance.mjs";
import { evolutionFromJson } from "./evolution.mjs";
import { normalizeBlockedReason } from "./blocked-reason.mjs";
import { normalizeIdem } from "./idem.mjs";
import { parsePriority } from "./priority.mjs";
import { isTerminalStatus } from "./status.mjs";

/** Every column `tasks` has, in a stable order (DTO ⇄ row translation). */
export const TASK_COLUMNS = Object.freeze([
  "id",
  "identifier",
  "project_id",
  "title",
  "description",
  "status",
  "priority",
  "kind",
  "labels",
  "sort_order",
  "assignee_id",
  // 0023 — the kind each reference was made under, beside the reference. A kind
  // describes an *act*, so it lives where the act is recorded; `actors` is one row
  // per person and cannot hold it.
  "assignee_kind",
  "reporter_id",
  "reporter_kind",
  "agent_session",
  "thread_id",
  "thread_source",
  "claimed_by",
  "claimed_kind",
  "claimed_at",
  "heartbeat_at",
  "blocked_at",
  "status_changed_at",
  "archived_at",
  "source_path",
  "source_hash",
  "meta_json",
  "report_latest_id",
  "delivery_round",
  "report_waiver_round",
  "report_waiver_reason",
  "report_waived_at",
  "version",
  "idem",
  "created_at",
  "updated_at",
  // M1 — the `awaiting` entry category (design §2.1). NULL unless the card is
  // waiting on a human.
  "awaiting_reason",
  // 0016 — what a `blocked` card is waiting for (SLA-inspection contract §7).
  // NULL unless a reason was written; appended by ALTER, so it is last.
  "blocked_reason",
  // 0025 — a review card's structural identity: the card it audits (an internal
  // task id, not the identifier `meta.review_of` carries) and the delivery round
  // it audits. Written once at creation; the trigger refuses every later change.
  "review_of_id",
  "review_round",
  // 0032 — the frozen acceptance baseline and its audit/optimistic-lock
  // counter. Seeded once, then only appended (or pruned by an audited human).
  "acceptance_json",
  "acceptance_revision",
  // 0038/0002 — the single acceptance decision (`off | auto | human`).
  "acceptance_mode",
  // ADR 0027 — the evolution brief: goal, criteria, evaluation, slice and
  // safety. `'{}'` on every non-evolution card; appended last like every other
  // post-baseline column.
  "evolution_json",
]);

const ISO_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** `meta_json` is TEXT in the schema; a broken value must not break a read. */
function decodeJsonObject(value) {
  if (value === null || value === undefined || value === "") return {};
  if (typeof value === "object") return value;
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// small validators (exported so commands can reuse the same wording)
// ---------------------------------------------------------------------------

/** @param {unknown} value */
export function isIsoMillis(value) {
  if (typeof value !== "string" || !ISO_MILLIS.test(value)) return false;
  return !Number.isNaN(new Date(value).getTime());
}

/**
 * Timestamps are TEXT, UTC, and always exactly 25 characters — lexicographic
 * order has to equal chronological order (the report gate and the SSE cursor
 * both compare them as strings).
 *
 * @param {unknown} value
 * @param {string} field
 * @returns {string}
 */
export function assertIsoMillis(value, field) {
  if (!isIsoMillis(value)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `${field} must be an ISO-8601 UTC timestamp with millisecond precision (2026-10-08T00:00:00.000Z)`,
      details: { field, received: value },
    });
  }
  return value;
}

/** Accept a Date or any parseable string; always return the canonical form. */
export function toIsoMillis(value, field = "timestamp") {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, { message: `${field} is an invalid Date`, details: { field } });
    }
    return value.toISOString();
  }
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `${field} is not a parseable timestamp`,
        details: { field, received: value },
      });
    }
    return parsed.toISOString();
  }
  throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message: `${field} must be a Date or an ISO-8601 string`,
    details: { field, received: typeof value },
  });
}

/** @param {unknown} value @param {string} field */
export function assertNonEmptyString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `${field} must be a non-empty string`,
      details: { field, received: value },
    });
  }
  return value;
}

/** @param {unknown} value */
export function isValidIdentifier(value) {
  return typeof value === "string" && IDENTIFIER_PATTERN.test(value);
}

/** `PROJ-0007` for project `proj` and serial 7. */
export function identifierFor(projectId, serial) {
  return identifierForPrefix(identifierPrefix(projectId), serial, projectId);
}

/**
 * `DEMO-X-0007` for the **effective prefix** `DEMO-X` and serial 7.
 *
 * The identifier shape is the same one `identifierFor` mints; what differs is
 * where the prefix comes from. `identifierFor` takes it from a project *id*
 * (the legacy path — an id that is also the prefix source), this one takes it
 * from the prefix a project *carries* (`projectPrefix`), so a project created
 * with an explicit prefix numbers its cards with it.
 *
 * The empty-prefix guard is the same guard, and it is load-bearing on both
 * paths: a project whose effective prefix resolves to nothing may not mint an
 * identifier at all, which is what stops an unusable project from handing out
 * `-0001` (C-PREFIX-1 M3's fallback path depends on this staying put).
 *
 * @param {string} prefix an already-effective prefix (see `projectPrefix`)
 * @param {number} serial 1-based
 * @param {string} [origin] what the refusal names — the project id, when the
 *   caller has one, so the message still points at a row the user can look up
 */
export function identifierForPrefix(prefix, serial, origin = prefix) {
  if (prefix === "") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `project id ${JSON.stringify(origin)} has no usable identifier prefix`,
      details: { field: "projectId", received: origin },
    });
  }
  return `${prefix}-${String(serial).padStart(4, "0")}`;
}

/** Labels are a JSON array of short unique strings; order matters (it is shown). */
export function normalizeLabels(value) {
  if (value === null || value === undefined || value === "") return [];
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value.split(",");
    }
  }
  if (!Array.isArray(parsed)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "labels must be an array of strings",
      details: { field: "labels", received: typeof value },
    });
  }
  const out = [];
  for (const label of parsed) {
    const text = String(label).trim();
    if (text === "") continue;
    if (text.length > LABEL_MAX_LEN) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `labels must be ${LABEL_MAX_LEN} characters or fewer`,
        details: { field: "labels", received: text },
      });
    }
    if (!out.includes(text)) out.push(text);
  }
  if (out.length > 32) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "a task may carry at most 32 labels",
      details: { field: "labels", count: out.length },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// create / update
// ---------------------------------------------------------------------------

/**
 * The kind recorded beside a reference (ADR 0041).
 *
 * A caller that states one must state a non-empty string — there is no
 * vocabulary to check it against, but a blank snapshot records nothing. One
 * that states nothing gets `fallback`: `null` when there is no reference at
 * all, and the lane's honest category when there is.
 *
 * @param {unknown} value the kind the caller stated, if any
 * @param {string|null} fallback the kind to record when none was stated
 * @param {string} field the wire field name, for the error details
 * @returns {string|null}
 */
function snapshotKind(value, fallback, field) {
  if (value === undefined || value === null) return fallback;
  if (!isActorKind(value)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `${field} must be a non-empty string`,
      details: { field, received: value },
    });
  }
  return value;
}

/**
 * Validate and default a task creation payload.
 *
 * @param {object} input
 * @param {{now: string, id: string, identifier: string, projectId?: string}} context
 * @returns {object} a Task DTO (id/identifier/version/timestamps filled in)
 */
export function normalizeTaskCreate(input, context) {
  if (input === null || typeof input !== "object") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, { message: "task payload must be an object" });
  }
  const { now, id, identifier } = context;
  assertIsoMillis(now, "now");

  const projectId = context.projectId ?? input.projectId;
  assertNonEmptyString(projectId, "projectId");
  assertNonEmptyString(id, "id");
  if (!isValidIdentifier(identifier)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `identifier ${JSON.stringify(identifier)} is not usable as a task identifier`,
      details: { field: "identifier", received: identifier },
    });
  }

  const status = input.status ?? STATUS.TODO;
  if (!STATUSES.includes(status)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `unknown status ${JSON.stringify(status)}`,
      details: { field: "status", received: status, allowed: STATUSES },
    });
  }
  // M1 — `in_progress → awaiting` is the only way a card may *become* awaiting
  // (design §2.1/§6), and the entry carries a payload: the human comment that
  // asked the question. A brand-new card has neither, so creating one directly
  // in that status would produce exactly the payload-less black box §2.1 calls a
  // defect. Refused here rather than left as a second door into the state.
  if (status === STATUS.AWAITING) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "a task cannot be created awaiting — move it there from in_progress",
      details: { field: "status", received: status, entry: `${STATUS.IN_PROGRESS} → ${STATUS.AWAITING}` },
      hint: { fix: `create it in progress, then: taskctl issue move <ref> ${STATUS.AWAITING} --reason ${AWAITING_REASONS[0]}` },
    });
  }

  const kind = input.kind ?? TASK_KIND.TASK;
  if (!TASK_KINDS.includes(kind)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `unknown kind ${JSON.stringify(kind)}`,
      details: { field: "kind", received: kind, allowed: TASK_KINDS },
    });
  }

  return {
    id,
    identifier,
    projectId,
    title: assertNonEmptyString(input.title, "title").trim(),
    description: input.description ?? "",
    status,
    priority: parsePriority(input.priority),
    kind,
    labels: normalizeLabels(input.labels),
    sortOrder: Number.isInteger(input.sortOrder) ? input.sortOrder : 0,
    assigneeId: input.assigneeId ?? null,
    // 0023 — the kind each reference was made under, beside the reference. A
    // fresh card has no links, so there is nothing to record yet — `null` here is
    // "no link", and `resolveAssignment` fills both halves of the pair in one
    // patch when a *name* is given, while these two carry the kind for a caller
    // that passed an id directly. A reference made by id is a reference like any
    // other (ADR 0041): with no kind stated the honest answer is the category —
    // `agent` for an assignee, `human` for a reporter — never a blank beside it.
    assigneeKind: snapshotKind(input.assigneeKind, input.assigneeId == null ? null : "agent", "assignee_kind"),
    reporterId: input.reporterId ?? null,
    reporterKind: snapshotKind(input.reporterKind, input.reporterId == null ? null : HUMAN_KIND, "reporter_kind"),
    agentSession: input.agentSession ?? null,
    threadId: input.threadId ?? null,
    threadSource: input.threadSource ?? null,
    claimedBy: null,
    // A fresh card is unclaimed, so there is no kind to record yet — the claim is
    // what writes both (`claimCas`).
    claimedKind: null,
    claimedAt: null,
    heartbeatAt: null,
    blockedAt: status === STATUS.BLOCKED ? now : null,
    // 0016 — the block's *class*, when the caller names one. Unrelated to the
    // status: the markdown importer carries a card's reason verbatim even when
    // the card is not currently `blocked`, and `moveCas` is what ties the value
    // to the status on a live move.
    blockedReason: normalizeBlockedReason(input.blockedReason),
    statusChangedAt: now,
    archivedAt: null,
    sourcePath: input.sourcePath ?? null,
    sourceHash: input.sourceHash ?? null,
    meta: input.meta ?? {},
    reportLatestId: null,
    deliveryRound: 1,
    // A waiver is per delivery round and is never set at creation (F-B1).
    reportWaiverRound: null,
    reportWaiverReason: null,
    reportWaivedAt: null,
    // M1 — a new card is not waiting on anybody (see the create guard above).
    awaitingReason: null,
    // 0025 — the structural review marker. `createTask` resolves the caller's
    // reference and stamps both fields; `normalizeTaskCreate` itself takes no
    // reference (the importer stamps its own after resolving).
    reviewOfId: null,
    reviewRound: null,
    // 0038/0002 — the single acceptance decision. The column default is `auto`;
    // the create resolver writes the real value.
    acceptanceMode: ACCEPTANCE_MODE.AUTO,
    // 0032 — the acceptance baseline. `createTask` seeds it from the card's
    // meta (or the review action's list); a direct write starts empty.
    acceptance: [],
    acceptanceRevision: 0,
    // ADR 0027 — the evolution brief. `createTask` builds it for
    // `kind='evolution'`; every other card carries `{}` (the shape trigger
    // refuses anything else).
    evolution: input.evolution ?? {},
    version: 1,
    idem: normalizeIdem(input.idem),
    createdAt: now,
    updatedAt: now,
  };
}

/** Fields a caller may change through `updateTask`. */
export const UPDATABLE_TASK_FIELDS = Object.freeze([
  "title",
  "description",
  "priority",
  "kind",
  "labels",
  "sortOrder",
  "assigneeId",
  "assigneeKind",
  "reporterId",
  "reporterKind",
  "agentSession",
  "threadId",
  "threadSource",
  "sourceHash",
  "meta",
  // ADR 0027 — the evolution brief. The command layer builds the next object
  // (append criteria, replace the goal or the slice cadence) and hands it here,
  // so the write rides the same `ifVersion` CAS as every other patch.
  "evolution",
]);

/**
 * Validate a partial update. `status` is *not* updatable here — it moves
 * through `moveStatus`, which is where the gate lives.
 *
 * @param {object} input
 * @param {{now: string}} context
 * @returns {object} only the provided fields, normalised
 */
export function normalizeTaskUpdate(input, context) {
  if (input === null || typeof input !== "object") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, { message: "task patch must be an object" });
  }
  assertIsoMillis(context.now, "now");

  if (input.status !== undefined) {
    throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
      message: "status is not a patchable field — use moveStatus/deliver",
      details: { field: "status", hint: "taskctl issue move <identifier> --to <status>" },
    });
  }

  const patch = {};
  for (const field of Object.keys(input)) {
    if (!UPDATABLE_TASK_FIELDS.includes(field)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `unknown task field ${JSON.stringify(field)}`,
        details: { field, allowed: UPDATABLE_TASK_FIELDS },
      });
    }
  }
  if (input.title !== undefined) patch.title = assertNonEmptyString(input.title, "title").trim();
  if (input.description !== undefined) patch.description = String(input.description);
  if (input.priority !== undefined) patch.priority = parsePriority(input.priority);
  if (input.kind !== undefined) {
    // ADR 0027 — the patch vocabulary is narrower than the create vocabulary:
    // `review` (marker-derived) and `evolution` (create-only) never move here.
    if (!UPDATABLE_KINDS.includes(input.kind)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `unknown kind ${JSON.stringify(input.kind)}`,
        details: { field: "kind", received: input.kind, allowed: UPDATABLE_KINDS },
        hint: {
          fix:
            "review cards are created with --review-of; an evolution is created with " +
            "--kind evolution and its kind never changes",
        },
      });
    }
    patch.kind = input.kind;
  }
  if (input.labels !== undefined) patch.labels = normalizeLabels(input.labels);
  if (input.sortOrder !== undefined) patch.sortOrder = Number(input.sortOrder);
  // `meta` is in UPDATABLE_TASK_FIELDS, so a caller may patch it — but M1 listed
  // it without copying it, which silently dropped the write. M2's
  // `issue update --meta k=v` (and the `--acceptance` sugar that lands in
  // `meta.acceptance`) is what surfaced it.
  if (input.meta !== undefined) {
    if (input.meta === null || typeof input.meta !== "object" || Array.isArray(input.meta)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "meta must be an object",
        details: { field: "meta", received: Array.isArray(input.meta) ? "array" : typeof input.meta },
      });
    }
    patch.meta = input.meta;
  }
  if (input.evolution !== undefined) {
    if (input.evolution === null || typeof input.evolution !== "object" || Array.isArray(input.evolution)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "evolution must be an object",
        details: {
          field: "evolution",
          received: Array.isArray(input.evolution) ? "array" : typeof input.evolution,
        },
      });
    }
    patch.evolution = input.evolution;
  }
  // The kind travels with its reference (0023): a caller that patches the
  // assignee may state what that assignee *is* in the same call, and one that
  // patches only the kind is stating something about the assignee already there.
  // `snapshotKind` passes `null` through (an unassign clears the pair) and
  // refuses a blank kind, the same rule the create path applies.
  if (input.assigneeKind !== undefined) {
    snapshotKind(input.assigneeKind, null, "assignee_kind");
  }
  if (input.reporterKind !== undefined) {
    snapshotKind(input.reporterKind, null, "reporter_kind");
  }
  for (const field of [
    "assigneeId",
    "assigneeKind",
    "reporterId",
    "reporterKind",
    "agentSession",
    "threadId",
    "threadSource",
    "sourceHash",
  ]) {
    if (input[field] !== undefined) patch[field] = input[field];
  }
  if (Object.keys(patch).length === 0) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "task patch is empty",
      details: { allowed: UPDATABLE_TASK_FIELDS },
    });
  }
  return patch;
}

// ---------------------------------------------------------------------------
// DTO ⇄ row
// ---------------------------------------------------------------------------

const CAMEL = {
  id: "id",
  identifier: "identifier",
  project_id: "projectId",
  title: "title",
  description: "description",
  status: "status",
  priority: "priority",
  kind: "kind",
  labels: "labels",
  sort_order: "sortOrder",
  assignee_id: "assigneeId",
  assignee_kind: "assigneeKind",
  reporter_id: "reporterId",
  reporter_kind: "reporterKind",
  agent_session: "agentSession",
  thread_id: "threadId",
  thread_source: "threadSource",
  claimed_by: "claimedBy",
  claimed_kind: "claimedKind",
  claimed_at: "claimedAt",
  heartbeat_at: "heartbeatAt",
  blocked_at: "blockedAt",
  status_changed_at: "statusChangedAt",
  archived_at: "archivedAt",
  source_path: "sourcePath",
  source_hash: "sourceHash",
  meta_json: "meta",
  report_latest_id: "reportLatestId",
  delivery_round: "deliveryRound",
  report_waiver_round: "reportWaiverRound",
  report_waiver_reason: "reportWaiverReason",
  report_waived_at: "reportWaivedAt",
  version: "version",
  idem: "idem",
  created_at: "createdAt",
  updated_at: "updatedAt",
  awaiting_reason: "awaitingReason",
  blocked_reason: "blockedReason",
  // 0025 — the review marker's structural half.
  review_of_id: "reviewOfId",
  review_round: "reviewRound",
  // 0038 — the single acceptance decision.
  acceptance_mode: "acceptanceMode",
  // 0032 — the frozen acceptance baseline and its revision.
  acceptance_json: "acceptance",
  acceptance_revision: "acceptanceRevision",
  // ADR 0027 — the evolution brief (decoded below, like `meta_json`).
  evolution_json: "evolution",
};

/**
 * Row → DTO. JSON columns are decoded here so no caller has to remember which
 * fields are stored as text.
 * @param {object} row
 */
export function taskFromRow(row) {
  if (row === null || row === undefined) return null;
  const task = {};
  for (const [column, field] of Object.entries(CAMEL)) {
    task[field] = row[column] === undefined ? null : row[column];
  }
  task.labels = normalizeLabels(row.labels ?? "[]");
  task.meta = decodeJsonObject(row.meta_json);
  // The column is the JSON text; the DTO carries the parsed list. `acceptance`
  // is the frozen baseline, never `meta.acceptance`.
  task.acceptance = acceptanceFromJson(row.acceptance_json);
  task.acceptanceRevision = Number(row.acceptance_revision ?? 0);
  // ADR 0027 — the evolution brief is JSON text in the column and an object on
  // the DTO; a non-evolution card reads `{}`.
  task.evolution = evolutionFromJson(row.evolution_json);
  return task;
}

/**
 * DTO → row, restricted to the columns present in `fields` (or all of them).
 * @param {object} task
 * @param {string[]} [fields] camelCase field names
 */
export function taskToRow(task, fields = Object.keys(CAMEL).map((c) => CAMEL[c])) {
  const row = {};
  const inverse = new Map(Object.entries(CAMEL).map(([column, field]) => [field, column]));
  for (const field of fields) {
    const column = inverse.get(field);
    if (column === undefined) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `taskToRow: unknown field ${JSON.stringify(field)}`,
        details: { field },
      });
    }
    const value = task[field];
    if (Array.isArray(value) || (value !== null && typeof value === "object")) {
      row[column] = JSON.stringify(value);
    } else {
      row[column] = value === undefined ? null : value;
    }
  }
  return row;
}

// ---------------------------------------------------------------------------
// lifecycle predicates
// ---------------------------------------------------------------------------

/**
 * Has this task been finished long enough to archive? (I6 — the DB only checks
 * "terminal"; the waiting period is policy.)
 *
 * @param {object} task a Task DTO
 * @param {{now: string, days?: number}} options
 */
export function isArchivable(task, options) {
  const { now, days = ARCHIVE_AFTER_DAYS } = options;
  if (!isTerminalStatus(task.status)) {
    throw new DomainError(ERROR_CODE.ARCHIVE_NOT_TERMINAL, {
      message: `only done/canceled tasks can be archived, this one is ${task.status}`,
      details: { taskId: task.id, status: task.status },
    });
  }
  if (task.archivedAt !== null) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "task is already archived",
      details: { taskId: task.id, archivedAt: task.archivedAt },
    });
  }
  const changedAt = task.statusChangedAt ?? task.updatedAt;
  const eligibleAt = new Date(new Date(changedAt).getTime() + days * 24 * 60 * 60 * 1000).toISOString();
  return { eligible: eligibleAt <= now, eligibleAt, days };
}

/**
 * Is a claim still live? A fresh heartbeat means somebody is working on it.
 * @param {object} task
 * @param {{now: string, freshMs?: number}} options
 */
export function isClaimFresh(task, options) {
  const { now, freshMs = HEARTBEAT_FRESH_MS } = options;
  if (task.heartbeatAt === null || task.heartbeatAt === undefined) return false;
  const age = new Date(now).getTime() - new Date(task.heartbeatAt).getTime();
  return age >= 0 && age <= freshMs;
}
