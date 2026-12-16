/**
 * Throwaway boards for the storage/commands tests.
 *
 * Every board is a fresh temp directory — `.data/` is never touched, and
 * card-shaped markdown outside the database is never read (F9). Call
 * `cleanupTempDirs()` from an `after` hook.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeDatabase, openDatabase } from "../../src/core/storage/driver.mjs";
import { applyMigrations } from "../../src/core/storage/migrations-runner.mjs";
import { ensureParentDir } from "../../src/core/storage/paths.mjs";
import { mapSqliteError } from "../../src/core/storage/sqlite-errors.mjs";
import { norm } from "../../src/foundation/norm.mjs";

/** A fixed, millisecond-width UTC stamp — tests never depend on the wall clock. */
export const TS = "2026-10-08T00:00:00.000Z";
/** A second stamp, one minute later, for "after" assertions. */
export const TS2 = "2026-10-08T00:01:00.000Z";
/** Seven days + a minute after TS — the archive window (I6). */
export const TS_AFTER_ARCHIVE_WINDOW = "2026-10-15T00:01:00.000Z";

const tempDirs = [];

/** @param {string} [prefix] */
export function makeTempDir(prefix = "meerkat-taskpanel-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Remove every temp dir created by this helper. */
export function cleanupTempDirs() {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best effort — a leftover temp dir must not fail a test run */
    }
  }
}

/** A clock that returns fixed (or sequential) stamps. */
export function fixedClock(...stamps) {
  let index = 0;
  const values = stamps.length > 0 ? stamps : [TS];
  return () => values[Math.min(index++, values.length - 1)];
}

/**
 * Open a migrated board in a temp directory.
 *
 * @param {{migrate?: boolean, prefix?: string}} [options]
 * @returns {Promise<{db: any, dir: string, dbPath: string, dataDir: string, close: () => void}>}
 */
export async function createTempBoard(options = {}) {
  const { migrate = true, prefix = "meerkat-taskpanel-board-" } = options;
  const dir = makeTempDir(prefix);
  const dataDir = join(dir, "data");
  const dbPath = join(dataDir, "board.sqlite");
  ensureParentDir(dbPath); // SQLite will not create the directory for us
  const db = await openDatabase({ path: dbPath });
  if (migrate) applyMigrations(db);
  return {
    db,
    dir,
    dbPath,
    dataDir,
    close() {
      closeDatabase(db);
    },
  };
}

/**
 * Run `fn` against a fresh board and always close it.
 * @template T
 * @param {(board: Awaited<ReturnType<typeof createTempBoard>>) => T|Promise<T>} fn
 * @param {{migrate?: boolean}} [options]
 */
export async function withBoard(fn, options = {}) {
  const board = await createTempBoard(options);
  try {
    return await fn(board);
  } finally {
    board.close();
  }
}

/**
 * Run a write and report the reason code it produced.
 *
 * This is how the contract tests talk to the database *directly* — no service
 * layer — so they prove the invariants live in the schema, not in a code path
 * someone might bypass.
 *
 * @param {() => unknown} fn
 * @returns {string} a reason code, or `"NO_ERROR"`
 */
export function reasonCode(fn) {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return mapSqliteError(err).code;
  }
}

// ---------------------------------------------------------------------------
// Raw row builders (direct SQL on purpose — repositories are under test too)
// ---------------------------------------------------------------------------

/**
 * Make sure an `actors` row exists for `value`, and return the id to reference it
 * by.
 *
 * `0020` made `tasks.claimed_by`, `comments.author_id` and
 * `task_reports.author_id` references to `actors(id)`, so a fixture that writes an
 * author or a claim must have an actor to point at. The row's **id is the given
 * value** — a fixture is synthetic, and this keeps a test's author assertion
 * reading the same string it passed in. A board without `actors` (pre-0019) is
 * left alone: those columns are free strings there and carry no foreign key.
 *
 * @param {any} db
 * @param {string|null|undefined} value
 * @param {string} [kind]
 * @returns {string|null|undefined}
 */
export function ensureActor(db, value, kind = "agent") {
  if (value === null || value === undefined || value === "") return value;
  const hasActors =
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'actors'").get() !== undefined;
  if (!hasActors) return value;
  let key;
  try {
    key = norm(String(value));
  } catch {
    return value; // a blank value can never be an actor; let the write fail loudly
  }
  // `actors.kind` exists between `0019` and `0023` and not outside that window, so
  // the column is named only when the board actually has it — the same
  // ask-the-schema rule `insertTask` follows for the `tasks` columns that come and
  // go. A fixture that always named it could not build a board on either side of
  // `0023`, and the `0023` test needs to build the *earlier* one on purpose.
  const hasKind = db.prepare("SELECT 1 FROM pragma_table_info('actors') WHERE name = 'kind'").get() !== undefined;
  const columns = ["id", ...(hasKind ? ["kind"] : []), "display_name", "normalized_name", "first_seen_at", "last_seen_at", "use_count"];
  const values = hasKind
    ? [String(value), kind, String(value), key, TS, TS, 1]
    : [String(value), String(value), key, TS, TS, 1];
  db.prepare(`INSERT OR IGNORE INTO actors(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...values);
  return String(value);
}

/** @param {any} db */
export function insertProject(db, overrides = {}) {
  const row = {
    id: "proj",
    name: "Project",
    created_at: TS,
    updated_at: TS,
    ...overrides,
  };
  // Idempotent: most tests want "the project exists", not "create it exactly once".
  db.prepare(
    `INSERT OR IGNORE INTO projects(id, name, next_task_number, labels, meta_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.name,
    row.next_task_number ?? 1,
    row.labels ?? "[]",
    row.meta_json ?? "{}",
    row.created_at,
    row.updated_at,
  );
  return row.id;
}

/** @param {any} db */
export function insertTask(db, overrides = {}) {
  const row = {
    id: "task-1",
    identifier: "PROJ-0001",
    project_id: "proj",
    title: "A task",
    status: "todo",
    created_at: TS,
    updated_at: TS,
    status_changed_at: TS,
    ...overrides,
  };
  // Five columns come and go across the migration history, and a fixture must
  // not name a column the board it is building does not have:
  //
  //   * `awaiting_reason` arrives with 0013;
  //   * `blocked_reason` arrives with 0016;
  //   * `assignee_kind`, `creator_kind`, `creator_id` are **removed** by 0019
  //     (the kind moved onto the actor, and the creator IS the reporter) — and
  //     `assignee_kind` **returns** with 0023, which moves the kind back onto the
  //     reference, beside `reporter_kind` and a new `claimed_kind`.
  //
  // Asking the schema (rather than a flag the caller has to remember) is what
  // keeps one helper usable against a legacy board and against a 0019 board.
  const columns = new Set(
    db.prepare("SELECT name FROM pragma_table_info('tasks')").all().map((r) => r.name),
  );
  // `0004` makes `kind='review'` the storage shape of a marker row. A fixture
  // that supplies the marker and says nothing about kind means a review, so it
  // gets the kind the board now requires — but only on a board whose schema
  // knows the third kind. A pre-0004 board is being seeded with the *old*
  // shape on purpose, and there kind stays `task`.
  const supportsReviewKind =
    /kind\s+IN\s*\([^)]*'review'/.test(
      String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'").get()?.sql ?? ""),
    );
  const derivedKind =
    row.kind ?? (supportsReviewKind && row.review_of_id ? "review" : "task");
  // ADR 0027 — an evolution row needs a well-formed brief, and its criteria are
  // also its acceptance baseline (two triggers check both). A fixture that
  // seeds `kind='evolution'` without saying otherwise gets the smallest legal
  // card; a test that wants different criteria passes both lists in step.
  // Frozen, because a card the fixture marks `todo` must be executable: 0010
  // refuses to release an unfrozen draft. A test that wants the draft passes
  // its own brief and `status: "backlog"`.
  const evolutionDefault = {
    goal: "the goal",
    criteria: ["criterion"],
    evaluation: { criterion: "review" },
    slice_rounds: 12,
    max_rounds: 12,
    frozen_by: "Terry",
    frozen_at: TS,
  };
  const evolutionJson =
    row.evolution_json ?? (derivedKind === "evolution" ? JSON.stringify(evolutionDefault) : "{}");
  const acceptanceJson =
    row.acceptance_json ??
    (derivedKind === "evolution" ? JSON.stringify(evolutionDefault.criteria) : "[]");
  const pairs = [
    ["id", row.id],
    ["identifier", row.identifier],
    ["project_id", row.project_id],
    ["title", row.title],
    ["description", row.description ?? ""],
    ["status", row.status],
    ["priority", row.priority ?? "medium"],
    ["kind", derivedKind],
    ["labels", row.labels ?? "[]"],
    ["sort_order", row.sort_order ?? 0],
    ["assignee_id", ensureActor(db, row.assignee_id ?? null)],
    ["reporter_id", ensureActor(db, row.reporter_id ?? null)],
    ["claimed_by", ensureActor(db, row.claimed_by ?? null)],
    ["claimed_at", row.claimed_at ?? null],
    ["heartbeat_at", row.heartbeat_at ?? null],
    ["blocked_at", row.blocked_at ?? null],
    ["status_changed_at", row.status_changed_at],
    ["archived_at", row.archived_at ?? null],
    ["source_path", row.source_path ?? null],
    ["source_hash", row.source_hash ?? null],
    ["version", row.version ?? 1],
    ["idem", row.idem ?? null],
    ["created_at", row.created_at],
    ["updated_at", row.updated_at],
  ];
  const optional = [
    // `assignee_kind` leaves with 0019 and returns with 0023; `reporter_kind` and
    // `claimed_kind` arrive with 0023. Which of them this board has is asked of
    // the schema, never assumed.
    ["assignee_kind", row.assignee_kind ?? null],
    ["reporter_kind", row.reporter_kind ?? null],
    ["claimed_kind", row.claimed_kind ?? null],
    ["creator_kind", row.creator_kind ?? null],
    ["creator_id", row.creator_id ?? null],
    ["awaiting_reason", row.awaiting_reason ?? null],
    ["blocked_reason", row.blocked_reason ?? null],
    // 0025 — a review card's structural marker. Absent before 0025, so the
    // schema is asked first (the same rule the columns above follow).
    ["review_of_id", row.review_of_id ?? null],
    ["review_round", row.review_round ?? null],
    // 0038/0002 — the single acceptance decision. A pre-0038 board has no such
    // column, so it is schema-probed like the rest. `auto` is the column
    // default, which is what a fixture that says nothing about acceptance means.
    ["acceptance_mode", row.acceptance_mode ?? "auto"],
    // 0005 — carried explicitly so a migration test can seed the JSON a
    // backfill reads. Absent before 0005, hence the schema probe.
    ["meta_json", row.meta_json ?? "{}"],
    // 0032 — the frozen baseline. Absent before 0032, hence the schema probe.
    // An evolution's criteria are its baseline (ADR 0027).
    ["acceptance_json", acceptanceJson],
    ["acceptance_revision", row.acceptance_revision ?? (derivedKind === "evolution" ? 1 : 0)],
    // ADR 0027 — the evolution brief. Absent before 0009, hence the probe.
    ["evolution_json", evolutionJson],
  ];
  for (const [column, value] of optional) {
    if (columns.has(column)) pairs.push([column, value]);
  }
  const baseColumns = pairs.map(([column]) => column);
  const values = pairs.map(([, value]) => value);
  db.prepare(
    `INSERT INTO tasks(${baseColumns.join(", ")}) VALUES (${baseColumns.map(() => "?").join(", ")})`,
  ).run(...values);
  return row.id;
}

/**
 * Append a comment. `author_kind` is the field M1's resume rule reads, so it is
 * a first-class override rather than something a test has to smuggle through
 * `refs`.
 *
 * @param {any} db
 * @param {{id?: string, task_id?: string, body?: string, kind?: string, author_kind?: string, author_id?: string, created_at?: string}} [overrides]
 */
export function insertComment(db, overrides = {}) {
  const row = {
    id: "c-1",
    task_id: "task-1",
    body: "a comment",
    kind: "discuss",
    author_kind: "agent",
    author_id: "linus",
    created_at: TS,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO comments(id, task_id, body, kind, author_kind, author_id, agent_session, refs_json, source_seq, version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.task_id,
    row.body,
    row.kind,
    row.author_kind,
    ensureActor(db, row.author_id, row.author_kind),
    row.agent_session ?? null,
    row.refs_json ?? "[]",
    row.source_seq ?? null,
    row.version ?? 1,
    row.created_at,
  );
  return row.id;
}

/** @param {any} db */
export function insertReport(db, overrides = {}) {
  const row = {
    task_id: "task-1",
    round: 1,
    conclusion: "done",
    acceptance_json: "[]",
    evidence_json: "[]",
    author_kind: "agent",
    author_id: "linus",
    created_at: TS,
    ...overrides,
  };
  // 0033 adds `is_rollup`; a board on either side of it must be buildable, so
  // the column is named only when the schema has it (the same rule `insertTask`
  // follows for the columns that come and go).
  const hasRollup = db
    .prepare("SELECT 1 FROM pragma_table_info('task_reports') WHERE name = 'is_rollup'")
    .get() !== undefined;
  const extra = hasRollup ? ", is_rollup" : "";
  const marker = hasRollup ? ", ?" : "";
  const info = db
    .prepare(
      `INSERT INTO task_reports(task_id, round, seg, session_id, conclusion, acceptance_json,
                                evidence_json, leftovers, author_kind, author_id, created_at${extra})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${marker})`,
    )
    .run(
      row.task_id,
      row.round,
      row.seg ?? null,
      row.session_id ?? null,
      row.conclusion,
      row.acceptance_json,
      row.evidence_json,
      row.leftovers ?? null,
      row.author_kind,
      ensureActor(db, row.author_id, row.author_kind),
      row.created_at,
      ...(hasRollup ? [row.is_rollup ?? 0] : []),
    );
  return Number(info.lastInsertRowid);
}

/** Current global revision. @param {any} db */
export function revision(db) {
  return Number(db.prepare("SELECT revision FROM global_revision WHERE singleton = 1").get().revision);
}

/**
 * An actor id → the name it carries, so a **core** test can assert "who
 * claimed/wrote this" without hard-coding the row's uuid. `0020` made the
 * attribution columns references, so the value a task/comment/report DTO carries
 * is an id; the *name* is the fact the test means. The wire-level suites no
 * longer need this: since Phase 7 the wire carries `author`/`claimed_by_actor`
 * refs, so those assert `…display_name` directly.
 *
 * @param {any} db
 * @param {string|null|undefined} id
 * @returns {string|null|undefined}
 */
export function actorName(db, id) {
  if (id === null || id === undefined) return id;
  const row = db.prepare("SELECT display_name FROM actors WHERE id = ?").get(id);
  return row === undefined ? id : row.display_name;
}

/** Row count of a table. @param {any} db @param {string} table */
export function countRows(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}
