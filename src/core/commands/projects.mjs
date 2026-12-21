/**
 * Project use-cases. Small on purpose: a project is a name, a label set and
 * free-form meta — the board does no directory management, so there is no path
 * rule left to enforce here.
 *
 * The identity rule that lives here is the **identifier prefix** (C-PREFIX-1).
 * A project numbers its cards with a prefix, and that prefix has two possible
 * sources, in this order:
 *
 *   1. the project's own, declared at creation as `meta.prefix` and normalized
 *      once, here, on the way in (the UI's only prefix input);
 *   2. otherwise the project's **id**, normalized (`identifierPrefix`) — the
 *      legacy path, which is every row that predates the slot and every project
 *      the CLI creates from `--id`.
 *
 * The read side of that order is `projectPrefix` (foundation/ids.mjs), used by both
 * the identifier allocator and the collision check below, so the two can never
 * disagree about what a project's prefix is.
 *
 * Two projects whose prefix resolves to the same token are indistinguishable on
 * the board — both would hand out `DEMO-0007` — so creation refuses a
 * prefix another project already owns. A declared prefix that normalizes to
 * *nothing* is refused too: it would leave a project that can never mint a card,
 * and (M8) a resolved prefix outside `^[A-Z0-9]{1,4}$` is refused on every
 * create path — declared, id-derived, or `ensure` on first creation. The rule is
 * creation-only: rows that already carry a longer or hyphenated token keep
 * reading and minting, because `projectPrefix` and identifier allocation are not
 * narrowed.
 */

import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import {
  PROJECT_PREFIX_MAX,
  PROJECT_PREFIX_META_KEY,
  identifierPrefix,
  isValidProjectPrefix,
  projectPrefix,
} from "../../foundation/ids.mjs";
import { ACTIVITY_EVENT, PROJECT_STATUSES } from "../../foundation/board-vocabulary.mjs";
import { HUMAN_KIND } from "../../foundation/constants.mjs";
import { transaction } from "../storage/unit-of-work.mjs";
import { actorOf } from "./context.mjs";

/** The request field a declared prefix arrives as — named in every refusal. */
const PROJECT_PREFIX_FIELD = `meta.${PROJECT_PREFIX_META_KEY}`;

/** Validate a project lifecycle status against the closed vocabulary. */
function assertProjectStatus(value) {
  if (typeof value !== "string" || !PROJECT_STATUSES.includes(value)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `invalid project status ${JSON.stringify(value)}; expected one of ${PROJECT_STATUSES.join(", ")}`,
      details: { field: "status", received: value, allowed: [...PROJECT_STATUSES] },
    });
  }
  return value;
}

/**
 * Refuse a project whose **effective prefix** an existing project already uses.
 * Runs inside the caller's create transaction, so the read and the insert
 * cannot be split by another writer (`BEGIN IMMEDIATE`), and a refusal leaves no
 * row behind.
 *
 * Both sides of the comparison are effective prefixes (M5): the candidate's and
 * each existing project's, so a project created with an explicit `meta.prefix`
 * of `demo` collides with one whose id is `demo` — the two differ only in
 * *where* the prefix came from, and the board cannot tell their cards apart.
 *
 * The comparison is against **every** project, archived included: archiving does
 * not retire a prefix, because the identifiers it handed out are still on cards.
 * A row whose id is *exactly* the requested id is not a collision — that is the
 * same project, and `repos.projects.create` already answers it with
 * `ID_CONFLICT` (409), not with a prefix refusal (400).
 *
 * Creation resolves a prefix through `normalizeDeclaredPrefix` or
 * `normalizeIdPrefix` before this runs, so the candidate is always a non-empty
 * 1-4 `[A-Z0-9]` token. An empty prefix is refused earlier (M4/M8), and a legacy
 * row that mints nothing is refused by `identifierForPrefix` on its first card,
 * not here.
 *
 * @param {object} repos
 * @param {{id?: string, prefix: string, field: string}} candidate the effective
 *   prefix to claim, and the request field it came from (for the refusal)
 */
function assertPrefixAvailable(repos, candidate) {
  const { id, prefix, field } = candidate;
  const conflict = repos.projects
    .list({ includeArchived: true })
    .filter((project) => project.id !== id && projectPrefix(project) === prefix)
    // Several projects can already share a prefix (history the board never
    // rejected). Name the same one every time so the refusal is deterministic.
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  if (conflict === undefined) return;
  throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message:
      field === PROJECT_PREFIX_FIELD
        ? `identifier prefix ${JSON.stringify(prefix)} is already used by project ` +
          `${JSON.stringify(conflict.id)}`
        : `project id ${JSON.stringify(id)} normalizes to identifier prefix ` +
          `${JSON.stringify(prefix)}, already used by project ${JSON.stringify(conflict.id)}`,
    details: { field, projectId: id, prefix, conflictProjectId: conflict.id },
  });
}

/**
 * The prefix a create **declares**, or `undefined` when it declares none.
 *
 * "Declared" is deliberately about the **key being present**, not about the
 * value being usable: `####` normalizes to nothing and must be refused (M4),
 * not quietly read as "no prefix declared" — the difference between those two
 * readings is precisely the zombie project that a stored-but-empty prefix
 * creates.
 *
 * @param {unknown} meta
 */
function declaredPrefix(meta) {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  return Object.prototype.hasOwnProperty.call(meta, PROJECT_PREFIX_META_KEY)
    ? meta[PROJECT_PREFIX_META_KEY]
    : undefined;
}

/**
 * Normalize a declared `meta.prefix` into what the project will store, or
 * refuse it (M4).
 *
 * Three shapes are refused, all the same defect at different strengths: a value
 * that is not a string (there is no sensible normalization of `null` — `String`
 * would happily mint the prefix `NULL`), a string that does not survive
 * normalization (`####`, `"   "`, `---`), and (M8) a normalized token outside
 * 1-4 `[A-Z0-9]` (`abcde` → `ABCDE`, `or c` → `OR-C`). Each would otherwise
 * leave a project that stores an unusable prefix and can therefore never mint a
 * card, or one whose cards print a token creation no longer accepts.
 *
 * The checks run in that order — type, empty, shape — and the caller's collision
 * check runs after them, so a value that fails the rule is never reported as a
 * collision.
 *
 * The refusal happens **before** the insert, so no row lands: this is checked on
 * the way in, not discovered on the first card.
 *
 * @param {unknown} value
 */
function normalizeDeclaredPrefix(value) {
  if (typeof value !== "string") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `project prefix must be a string, got ${value === null ? "null" : typeof value}`,
      details: { field: PROJECT_PREFIX_FIELD, received: value },
    });
  }
  const prefix = identifierPrefix(value);
  if (prefix === "") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `project prefix ${JSON.stringify(value)} has no usable identifier prefix`,
      details: { field: PROJECT_PREFIX_FIELD, received: value },
    });
  }
  if (!isValidProjectPrefix(prefix)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message:
        `project prefix ${JSON.stringify(value)} normalizes to ${JSON.stringify(prefix)}, ` +
        `which is not 1-${PROJECT_PREFIX_MAX} characters of A-Z and 0-9`,
      details: { field: PROJECT_PREFIX_FIELD, received: value, prefix, max: PROJECT_PREFIX_MAX },
    });
  }
  return prefix;
}

/**
 * The prefix a create's **id** resolves to, or a refusal (M8).
 *
 * Two failures, deliberately distinct. An id that normalizes to nothing
 * (`###`) names no token at all; an id whose token is outside the creation rule
 * (`other` → `OTHER`, `demo-x` → `DEMO-X`) asks for a prefix the board no longer
 * accepts for a new project. Both carry the id and a `hint.fix` naming the
 * prefix flag: the id is about to become a card prefix, so the caller's next
 * move is to choose a shorter id or declare the prefix explicitly.
 *
 * Legacy rows are untouched by this: only a **create** calls it, and
 * `projectPrefix` still reads a long or hyphenated id-derived token as before.
 *
 * @param {string} projectId
 */
function normalizeIdPrefix(projectId) {
  const fix = {
    fix:
      `run \`taskctl project create --prefix <p>\` with 1-${PROJECT_PREFIX_MAX} ` +
      "characters of A-Z and 0-9",
  };
  const prefix = identifierPrefix(projectId);
  if (prefix === "") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `project id ${JSON.stringify(projectId)} has no usable identifier prefix`,
      details: { field: "id", projectId, prefix: "", max: PROJECT_PREFIX_MAX },
      hint: fix,
    });
  }
  if (!isValidProjectPrefix(prefix)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message:
        `project id ${JSON.stringify(projectId)} normalizes to identifier prefix ${JSON.stringify(prefix)}, ` +
        `which is not 1-${PROJECT_PREFIX_MAX} characters of A-Z and 0-9`,
      details: { field: "id", projectId, prefix, max: PROJECT_PREFIX_MAX },
      hint: fix,
    });
  }
  return prefix;
}

/**
 * A create with neither a declared `meta.prefix` nor an id used to mint a UUID
 * and derive its prefix from that. M8 closes the branch: there is nothing to
 * validate, and the caller must say what the project's cards should be called.
 */
function missingPrefixRefusal() {
  return new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message: "a project needs an identifier prefix: declare meta.prefix or an id",
    details: { field: PROJECT_PREFIX_FIELD, max: PROJECT_PREFIX_MAX },
    hint: {
      fix:
        `run \`taskctl project create --prefix <p> --name <name>\` with 1-${PROJECT_PREFIX_MAX} ` +
        "characters of A-Z and 0-9",
    },
  });
}

/**
 * The reserved key is not the client's to write (M6): a project's prefix is
 * fixed at creation, so an update neither replaces it nor introduces one. A
 * project that numbers its cards off its id keeps doing so however a
 * `--meta prefix=…` or a PATCH body asks; a project created with a prefix keeps
 * that prefix even if the update's meta merge carried a different one in.
 *
 * Dropping the key rather than refusing the update keeps `meta` what it is
 * everywhere else — a merge **delta**: the rest of the patch still lands.
 *
 * @param {unknown} meta
 */
function withoutPrefix(meta) {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return meta;
  const { [PROJECT_PREFIX_META_KEY]: _reserved, ...rest } = meta;
  return rest;
}

/**
 * @param {object} ctx
 * @param {{id?: string, name: string, labels?: string[], meta?: object, readme?: string, actor?: object}} input
 */
export function createProject(ctx, input) {
  if (input.status !== undefined) assertProjectStatus(input.status);
  const actor = actorOf(input.actor ?? { kind: HUMAN_KIND, id: "local" });
  return transaction(
    ctx.db,
    () => {
      const declared = declaredPrefix(input.meta);
      // The prefix this project will number its cards with. A declared one is
      // normalized and validated first; an explicit id supplies it otherwise; a
      // create with neither is refused (M8 — it used to mint a UUID whose token
      // was never checked). Every path ends at a 1-4 `[A-Z0-9]` token before the
      // collision check runs.
      let prefix;
      if (declared !== undefined) {
        prefix = normalizeDeclaredPrefix(declared);
      } else if (input.id === undefined || input.id === null) {
        throw missingPrefixRefusal();
      } else {
        prefix = normalizeIdPrefix(input.id);
      }
      assertPrefixAvailable(ctx.repos, {
        id: input.id,
        prefix,
        field: declared === undefined ? "id" : PROJECT_PREFIX_FIELD,
      });
      // Store the prefix **normalized**, once, at the boundary (M2) — it is
      // written back into the meta the caller sent, so what the row carries is
      // already the value the allocator will read. An undeclared prefix is not
      // written at all: an *absent* key is what keeps the id fallback reachable,
      // where a stored `""` would be a prefix that mints nothing.
      const meta = declared === undefined
        ? input.meta
        : { ...(input.meta ?? {}), [PROJECT_PREFIX_META_KEY]: prefix };
      const project = ctx.repos.projects.create({
        ...input,
        meta,
        now: ctx.now(),
      });
      ctx.repos.activities.append({
        taskId: null,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.PROJECT_CREATED,
        changes: { project: project.id },
        createdAt: ctx.now(),
      });
      return project;
    },
    { op: "projects.create" },
  );
}

/**
 * Create a project if its id is absent, or return the existing row untouched.
 *
 * "Ensure" is the idempotent form of `createProject`: the second call is a
 * read, not an update. Nothing about an existing project changes — its name,
 * labels, meta and readme are the caller's earlier decisions, not
 * this call's. A race that reaches `createProject`
 * after another writer created the same id surfaces as `ID_CONFLICT`; it is
 * read back as "already existed" rather than leaking a conflict to an
 * idempotent caller.
 *
 * @param {object} ctx
 * @param {{id: string, name: string, labels?: string[], meta?: object, readme?: string|null, actor?: object}} input
 * @returns {{project: object, created: boolean}}
 */
export function ensureProject(ctx, input) {
  const existing = getProject(ctx, { id: input.id });
  if (existing !== null && existing !== undefined) return { project: existing, created: false };
  try {
    return { project: createProject(ctx, input), created: true };
  } catch (err) {
    if (err instanceof DomainError && err.code === ERROR_CODE.ID_CONFLICT) {
      const project = getProject(ctx, { id: input.id });
      if (project !== null && project !== undefined) return { project, created: false };
    }
    throw err;
  }
}

/**
 * @param {object} ctx
 * @param {{id: string, patch: {name?: string, labels?: string[], meta?: object, readme?: string|null, status?: string}, actor?: object}} input
 */
export function updateProject(ctx, input) {
  const patch = { ...input.patch };
  if (patch.status !== undefined) {
    patch.status = assertProjectStatus(patch.status);
  }
  if (patch.meta !== undefined) {
    // The stored prefix survives whatever the patch carried (M6).
    // The slot is read from the row, not from the patch — including when the
    // HTTP layer already merged the current meta into the patch, which is what
    // makes "restore it" the same operation on both entries.
    const stored = declaredPrefix(ctx.repos.projects.get(input.id)?.meta);
    patch.meta = withoutPrefix(patch.meta);
    if (stored !== undefined) patch.meta = { ...patch.meta, [PROJECT_PREFIX_META_KEY]: stored };
  }
  const actor = actorOf(input.actor ?? { kind: HUMAN_KIND, id: "local" });
  return transaction(
    ctx.db,
    () => {
      const before = ctx.repos.projects.get(input.id);
      const project = ctx.repos.projects.update(input.id, { ...patch, now: ctx.now() });
      const changes = { project: input.id, fields: Object.keys(patch) };
      if (patch.status !== undefined && before !== null) {
        changes.from = before.status;
        changes.to = project.status;
      }
      ctx.repos.activities.append({
        taskId: null,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.PROJECT_UPDATED,
        changes,
        createdAt: ctx.now(),
      });
      return project;
    },
    { op: "projects.update" },
  );
}

/** @param {object} ctx @param {{id: string}} input */
export function getProject(ctx, input) {
  return ctx.repos.projects.get(input.id);
}

/** @param {object} ctx @param {{includeArchived?: boolean, status?: string|string[]}} [filter] */
export function listProjects(ctx, filter = {}) {
  if (filter.status !== undefined) {
    const raw = Array.isArray(filter.status) ? filter.status : [filter.status];
    const statuses = raw.map((value) => assertProjectStatus(value));
    return ctx.repos.projects.list({ ...filter, status: statuses });
  }
  return ctx.repos.projects.list(filter);
}

/** @param {object} ctx @param {{id: string, readme: string|null, actor?: object}} input */
export function readmeSet(ctx, input) {
  const actor = actorOf(input.actor ?? { kind: HUMAN_KIND, id: "local" });
  return transaction(
    ctx.db,
    () => {
      const project = ctx.repos.projects.update(input.id, { readme: input.readme, now: ctx.now() });
      ctx.repos.activities.append({
        taskId: null,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.PROJECT_UPDATED,
        changes: { project: input.id, fields: ["readme"] },
        createdAt: ctx.now(),
      });
      return project;
    },
    { op: "projects.update" },
  );
}

/** @param {object} ctx @param {{id: string}} input */
export function readmeGet(ctx, input) {
  const project = ctx.repos.projects.get(input.id);
  if (project === null) {
    throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no project ${input.id}`, details: { projectId: input.id } });
  }
  return project.readme;
}
