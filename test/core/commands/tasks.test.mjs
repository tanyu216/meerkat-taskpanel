/**
 * Step 12: task commands, the delivery gate and `deliver` (card A7, V6).
 *
 * The eight gate scenarios from the plan's §5 "报告门禁专项用例" live here,
 * driven through the *service* layer, while `test/contract/state-machine.test.mjs`
 * drives the same rules straight into SQL. Both must agree.
 *
 * Accounting convention asserted below: a write command costs one revision for
 * the row it changed plus one for the audit row it appended. What must never
 * happen is a *third* bump from the nested round update — that is the
 * regression this file guards (plan §3.3.6③).
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { createCommands, createContext } from "../../../src/core/commands/index.mjs";
import { advanceContainer } from "../../../src/core/commands/rollup.mjs";
import { mustFixItems } from "../../../src/core/domain/workflow.mjs";
import { createRepositories } from "../../../src/core/storage/repositories/index.mjs";
import {
  ACCEPTANCE_TRUNCATION_MARKER,
  ROLLUP_NO_EVIDENCE_NOTE,
} from "../../../src/foundation/constants.mjs";
import { DomainError } from "../../../src/foundation/errors.mjs";
import {
  TS,
  TS2,
  actorName,
  cleanupTempDirs,
  countRows,
  ensureActor,
  insertReport,
  insertTask,
  revision,
  withBoard,
} from "../../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const AGENT = { kind: "agent", id: "linus" };
const HUMAN = { kind: "human", id: "Terry" };

/** A board with repositories, commands and one project. */
async function board(fn, { clock } = {}) {
  return withBoard(({ db }) => {
    const repos = createRepositories(db);
    const ctx = createContext({
      db,
      repos,
      ...(clock === undefined ? {} : { clock }),
    });
    const commands = createCommands(ctx);
    commands.createProject({ id: "proj", name: "Project", actor: HUMAN });
    return fn({ db, repos, ctx, commands });
  });
}

/** Activity events recorded against one task (the project row is not ours). */
const activitiesFor = (db, taskId) =>
  db
    .prepare("SELECT event FROM task_activities WHERE task_id = ? ORDER BY id")
    .all(taskId)
    .map((row) => row.event);

const report = (overrides = {}) => ({
  conclusion: "M1 core is done.",
  acceptance: [{ text: "domain has no Node I/O", status: "met", note: "evidence[1] — the purity test" }],
  evidence: [{ kind: "commit", sha: "dcd7d15" }],
  author: AGENT,
  ...overrides,
});

/**
 * Record a current-round APPROVE on a delivered card and close the review.
 * A human close of a `human` card — and a human fallback on an `auto` card —
 * both require this evidence in the post-0002 model.
 */
function approveReview(commands, original) {
  const review = commands.createTask({
    projectId: original.projectId,
    title: `Review ${original.identifier}`,
    allowDup: true,
    reviewOf: original.identifier,
    reviewRound: original.deliveryRound,
    actor: AGENT,
  });
  commands.claim({ id: review.id, actor: AGENT });
  commands.deliver({
    taskId: review.id,
    report: report({
      conclusion: "VERDICT: APPROVE\nlooks good",
      evidence: [
        { kind: "commit", sha: "dcd7d15" },
        { kind: "command", cmd: "node --test test/io.test.mjs", exit_code: 0 },
      ],
    }),
    actor: AGENT,
  });
  commands.moveStatus({ id: review.id, to: "done", actor: HUMAN });
  return review;
}

describe("commands/tasks — create and update", () => {
  it("creates a task, allocates its identifier and writes exactly one activity", async () => {
    await board(async ({ db, commands }) => {
      const before = revision(db);
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });

      assert.equal(task.identifier, "PROJ-0001");
      assert.equal(task.status, "todo");
      assert.equal(task.deliveryRound, 1);
      assert.equal(countRows(db, "tasks"), 1);
      assert.deepEqual(activitiesFor(db, task.id), ["task_created"]);
      const activity = db.prepare("SELECT * FROM task_activities WHERE task_id = ?").get(task.id);
      assert.equal(activity.actor_id, "linus");
      assert.equal(revision(db), before + 2, "one bump for the task, one for the audit row");

      commands.createTask({ projectId: "proj", title: "Second", actor: AGENT });
      assert.equal(commands.listTasks()[0].identifier, "PROJ-0001", "identifiers do not repeat");
      assert.equal(commands.listTasks()[1].identifier, "PROJ-0002");
    });
  });

  it("puts the project id on the task_created activity (the loop's local-project filter reads it)", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      const activity = db
        .prepare("SELECT changes_json FROM task_activities WHERE event='task_created' AND task_id = ?")
        .get(task.id);
      assert.equal(JSON.parse(activity.changes_json).project_id, "proj");
    });
  });

  it("refuses an unknown project and a bad payload, writing nothing", async () => {
    await board(async ({ db, commands }) => {
      const before = revision(db);
      assert.throws(() => commands.createTask({ projectId: "nope", title: "x", actor: AGENT }), (err) => {
        assert.equal(err.code, "NOT_FOUND");
        return true;
      });
      assert.throws(() => commands.createTask({ projectId: "proj", title: "", actor: AGENT }), (err) => {
        assert.equal(err.code, "VALIDATION_FAILED");
        return true;
      });
      assert.throws(() => commands.createTask({ projectId: "proj", title: "x" }), (err) => {
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.equal(err.details.field, "actor");
        return true;
      });
      assert.equal(countRows(db, "tasks"), 0);
      assert.equal(revision(db), before, "a refused command changes nothing");
      assert.equal(commands.getProject({ id: "proj" }).nextTaskNumber, 1, "the serial was not burned");
    });
  });

  it("refuses to create a task directly in a delivery state (M3fix D1)", async () => {
    await board(async ({ db, commands }) => {
      const before = revision(db);

      // `in_review`/`done` presuppose a delivery a new task has not made, so a
      // create there is refused exactly like a reportless move: REPORT_REQUIRED,
      // the same details and the same repair hint.
      for (const status of ["in_review", "done"]) {
        assert.throws(
          () => commands.createTask({ projectId: "proj", title: "Too soon", status, actor: AGENT }),
          (err) => {
            assert.equal(err.code, "REPORT_REQUIRED", `status=${status}`);
            assert.equal(err.details.round, 1);
            assert.deepEqual(err.details.existingRounds, []);
            assert.match(err.hint.command, /issue deliver PROJ-0001/);
            return true;
          },
        );
      }

      assert.equal(countRows(db, "tasks"), 0, "nothing was written");
      assert.equal(revision(db), before, "a refused create changes nothing");
      assert.equal(commands.getProject({ id: "proj" }).nextTaskNumber, 1, "the serial was not burned");

      // The states a task *may* start in still work.
      for (const status of ["todo", "backlog", "blocked"]) {
        assert.equal(
          commands.createTask({ projectId: "proj", title: `Starts in ${status}`, status, actor: AGENT }).status,
          status,
        );
      }
    });
  });

  it("resolves the assignee in the same transaction (event-driven dictionary)", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Ship M1",
        assignee: "Linus",
        assigneeKind: "agent",
        actor: AGENT,
      });
      assert.equal(countRows(db, "actors"), 1);
      const entry = commands.listActors({})[0];
      assert.equal(task.assigneeId, entry.id);
      assert.equal(entry.kind, "agent", "the actor's kind lives on the actor row");
      assert.equal(entry.displayName, "Linus");
      assert.equal(entry.useCount, 1);

      const activity = db.prepare("SELECT changes_json FROM task_activities WHERE event='task_created'").get();
      assert.deepEqual(JSON.parse(activity.changes_json).dictionaries, [
        { dictionary: "assignee", id: entry.id, displayName: "Linus", action: "created", kind: "agent" },
      ]);
    });
  });

  // TP-0441 — the dictionary audit carries the kind the reference was written
  // under, so a reassignment's old snapshot stays readable in the older event
  // (the activities table is append-only).
  it("records the assigned kind in the dictionary audit, and keeps the old one on reassignment", async () => {
    await board(({ db, commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Ship M1",
        assignee: "Linus",
        assigneeKind: "claude",
        actor: AGENT,
      });
      assert.equal(task.assigneeKind, "claude");

      const created = JSON.parse(
        db.prepare("SELECT changes_json FROM task_activities WHERE event='task_created'").get().changes_json,
      );
      assert.equal(created.dictionaries[0].kind, "claude", "the created reference records the platform");

      const updated = commands.updateTask({
        id: task.id,
        assignee: "Turing",
        assigneeKind: "codex",
        actor: AGENT,
      });
      assert.equal(updated.assigneeKind, "codex");
      const reassigned = JSON.parse(
        db
          .prepare("SELECT changes_json FROM task_activities WHERE event='task_updated' ORDER BY id DESC")
          .get().changes_json,
      );
      assert.equal(reassigned.dictionaries[0].kind, "codex", "the reassignment records its own kind");

      // Both events survive: the append-only trail still says `claude` was the
      // assignment's kind before the change.
      const kinds = db
        .prepare("SELECT changes_json FROM task_activities ORDER BY id")
        .all()
        .flatMap((row) => JSON.parse(row.changes_json).dictionaries ?? [])
        .map((entry) => entry.kind);
      assert.deepEqual(kinds, ["claude", "codex"]);
    });
  });

  // TP-0441 review round 1 — an assignment made by *id* is a reference like any
  // other: the stated kind travels with it instead of being dropped because no
  // dictionary name was resolved, and with none stated the snapshot becomes the
  // honest unknown rather than the previous holder's platform.
  it("writes the kind on an id-path assignment, and overwrites the old snapshot", async () => {
    await board(({ commands }) => {
      const first = commands.createTask({
        projectId: "proj",
        title: "First",
        assignee: "Linus",
        assigneeKind: "claude",
        actor: AGENT,
      });
      const turing = commands.createTask({
        projectId: "proj",
        title: "Second",
        assignee: "Turing",
        assigneeKind: "codex",
        actor: AGENT,
      });

      const explicit = commands.updateTask({
        id: first.id,
        patch: { assigneeId: turing.assigneeId },
        assigneeKind: "pi",
        actor: AGENT,
      });
      assert.equal(explicit.assigneeId, turing.assigneeId);
      assert.equal(explicit.assigneeKind, "pi", "a stated kind lands beside an id, not only beside a name");

      const unknown = commands.updateTask({
        id: first.id,
        patch: { assigneeId: first.assigneeId },
        actor: AGENT,
      });
      assert.equal(
        unknown.assigneeKind,
        "agent",
        "an id-only reassignment records the honest unknown, not the replaced snapshot",
      );

      const created = commands.createTask({
        projectId: "proj",
        title: "By id",
        assigneeId: turing.assigneeId,
        allowDup: true,
        actor: AGENT,
      });
      assert.equal(created.assigneeKind, "agent", "a create by id with no kind records the honest unknown");
      const createdExplicit = commands.createTask({
        projectId: "proj",
        title: "By id, stated",
        assigneeId: turing.assigneeId,
        assigneeKind: "codex",
        allowDup: true,
        actor: AGENT,
      });
      assert.equal(createdExplicit.assigneeKind, "codex");

      const reported = commands.updateTask({
        id: first.id,
        patch: { reporterId: turing.assigneeId },
        actor: AGENT,
      });
      assert.equal(reported.reporterKind, "human", "an id-only reporter keeps the human default");
      const reportedExplicit = commands.updateTask({
        id: first.id,
        patch: { reporterId: turing.assigneeId },
        reporterKind: "codex",
        actor: AGENT,
      });
      assert.equal(reportedExplicit.reporterKind, "codex");

      const kindOnly = commands.updateTask({ id: first.id, reporterKind: "pi", actor: AGENT });
      assert.equal(kindOnly.reporterKind, "pi", "a kind-only patch describes the reference already on the card");

      assert.throws(
        () =>
          commands.updateTask({
            id: first.id,
            patch: { assigneeId: turing.assigneeId },
            assigneeKind: "",
            actor: AGENT,
          }),
        (error) => error.code === "VALIDATION_FAILED",
        "a blank snapshot kind is refused on the id path too",
      );
    });
  });

  it("records a human writer as the reporter when the create names nobody (the creator IS the reporter)", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: HUMAN });

      assert.notEqual(task.reporterId, null, "a human's own card names them as reporter");
      assert.equal(task.reporterKind, "human");
      const entry = commands.listActors({})[0];
      assert.equal(task.reporterId, entry.id);
      assert.equal(entry.displayName, "Terry");
      assert.equal(entry.useCount, 1, "the reporter reference is a dictionary use");
    });
  });

  it("leaves an agent's card reporterless — an agent may not claim the human filed it", async () => {
    await board(({ db, commands }) => {
      // The default is human-only. `claude` is the interactive writer and
      // `system` the board's; widening it to either would make an agent's churn
      // read as the leader dispatching work (SLA).
      for (const kind of ["agent", "claude", "system"]) {
        const task = commands.createTask({
          projectId: "proj",
          title: `Ship ${kind}`,
          actor: { kind, id: `${kind}-writer` },
        });
        assert.equal(task.reporterId, null, kind);
        assert.equal(task.reporterKind, null, kind);
      }
      assert.equal(countRows(db, "actors"), 0);
    });
  });

  it("keeps an explicit reporter (and an explicit reporter id) over the human default", async () => {
    await board(({ commands }) => {
      const named = commands.createTask({ projectId: "proj", title: "one", reporter: "Sam", actor: HUMAN });
      assert.equal(commands.listActors({})[0].displayName, "Sam", "the named reporter, not the writer");
      assert.equal(named.reporterId, commands.listActors({})[0].id);

      const samId = named.reporterId;
      const byId = commands.createTask({ projectId: "proj", title: "two", reporterId: samId, actor: HUMAN });
      assert.equal(byId.reporterId, samId);
      assert.equal(commands.listActors({}).length, 1, "no second row, and no autofill overwrite");
    });
  });

  it("reuses the human's row instead of growing a twin", async () => {
    await board(({ commands }) => {
      commands.createTask({ projectId: "proj", title: "filed for Terry", reporter: "Terry", actor: AGENT });
      const byHuman = commands.createTask({ projectId: "proj", title: "Terry's own", actor: HUMAN });

      assert.equal(commands.listActors({}).length, 1);
      assert.equal(byHuman.reporterId, commands.listActors({})[0].id);
      assert.equal(commands.listActors({})[0].useCount, 2);
    });
  });

  it("rolls the dictionary back with the task when the create fails", async () => {
    await board(async ({ db, commands, repos }) => {
      // A name that only fails later: an ambiguous one.
      commands.createTask({ projectId: "proj", title: "one", assignee: "Linus Torvalds", actor: AGENT });
      repos.dictionary.upsert({
        kind: "assignee",
        actorKind: "agent",
        normalizedName: "linus",
        displayName: "Linus",
        now: TS,
      });

      assert.throws(
        () => commands.createTask({ projectId: "proj", title: "two", assignee: "lin", actor: AGENT }),
        (err) => {
          assert.equal(err.code, "DICTIONARY_AMBIGUOUS");
          assert.equal(err.details.candidates.length, 2);
          return true;
        },
      );
      assert.equal(countRows(db, "tasks"), 1, "the failed create left no task");
      assert.equal(countRows(db, "actors"), 2, "and no stray dictionary row");
    });
  });

  it("patches with a version check and records one activity", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      const before = revision(db);
      const updated = commands.updateTask({
        id: task.id,
        ifVersion: 1,
        patch: { title: "Ship M1 (renamed)", priority: "high" },
        actor: AGENT,
      });
      assert.equal(updated.title, "Ship M1 (renamed)");
      assert.equal(updated.priority, "high");
      assert.equal(updated.version, 2);
      assert.equal(revision(db), before + 2);
      assert.deepEqual(activitiesFor(db, task.id), ["task_created", "task_updated"]);

      const after = revision(db);
      assert.throws(
        () => commands.updateTask({ id: task.id, ifVersion: 1, patch: { title: "stale" }, actor: AGENT }),
        (err) => err.code === "VERSION_CONFLICT",
      );
      assert.equal(revision(db), after, "a lost CAS changes nothing");
      assert.deepEqual(activitiesFor(db, task.id), ["task_created", "task_updated"]);
    });
  });

  it("canonicalizes the review marker from the immutable columns on update", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        reviewOf: original.identifier,
        reviewRound: 1,
        actor: AGENT,
      });

      const updated = commands.updateTask({
        id: review.id,
        patch: { meta: { ...review.meta, review_of: "PROJ-9999", review_round: 9, team: "panel" } },
        actor: AGENT,
      });

      assert.equal(updated.meta.review_of, original.identifier, "the column wins");
      assert.equal(updated.meta.review_round, 1);
      assert.equal(updated.meta.team, "panel", "other keys are untouched");
      assert.equal(updated.reviewOfId, original.id, "the column never moves");
    });
  });

  it("strips a meta marker from a card with no structural marker, and keeps rework_round", async () => {
    await board(async ({ commands }) => {
      const card = commands.createTask({ projectId: "proj", title: "Original", actor: AGENT });
      const updated = commands.updateTask({
        id: card.id,
        patch: { meta: { ...card.meta, review_of: "PROJ-9999", review_round: 4, rework_round: "2" } },
        actor: AGENT,
      });

      assert.equal(Object.hasOwn(updated.meta, "review_of"), false);
      assert.equal(Object.hasOwn(updated.meta, "review_round"), false);
      assert.equal(updated.meta.rework_round, "2", "the loop's write survives");
    });
  });

  it("lists the cards that review one card, through both order modes", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        reviewOf: original.identifier,
        reviewRound: 1,
        actor: AGENT,
      });
      commands.createTask({ projectId: "proj", title: "Unrelated", actor: AGENT });

      assert.deepEqual(
        commands.listTasks({ reviewOfId: original.id }).map((task) => task.id),
        [review.id],
      );

      // The order is the default; the per-card projection is still opt-in.
      const ordered = commands.listOrderedTasks({ reviewOfId: original.id, orderDebug: true });
      assert.deepEqual(ordered.tasks.map((task) => task.id), [review.id]);
      assert.deepEqual(ordered.orderDebug.map((entry) => entry.id), [review.id]);
    });
  });
});

describe("commands/tasks — the review kind (ADR 0014)", () => {
  function deliveredOriginal(commands) {
    const original = commands.createTask({
      projectId: "proj",
      title: "Original",
      acceptanceMode: "auto",
      actor: AGENT,
    });
    commands.claim({ id: original.id, actor: AGENT });
    commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
    return original;
  }

  function reviewOf(commands, original, extra = {}) {
    return commands.createTask({
      projectId: "proj",
      title: "Review",
      allowDup: true,
      reviewOf: original.identifier,
      reviewRound: 1,
      actor: AGENT,
      ...extra,
    });
  }

  it("lands --review-of as kind=review, and accepts an explicit review kind", async () => {
    await board(async ({ commands }) => {
      const original = deliveredOriginal(commands);
      const implicit = reviewOf(commands, original);
      assert.equal(implicit.kind, "review");
      assert.equal(implicit.reviewOfId, original.id);
      assert.equal(implicit.reviewRound, 1);

      const explicit = reviewOf(commands, original, { kind: "review" });
      assert.equal(explicit.kind, "review", "the resolver lands the stored kind");
      assert.equal(explicit.reviewOfId, original.id);
    });
  });

  it("refuses kind=review without a marker, and an epic carrying one", async () => {
    await board(async ({ db, commands }) => {
      const before = revision(db);
      assert.throws(
        () => commands.createTask({ projectId: "proj", title: "No marker", kind: "review", actor: AGENT }),
        (err) => {
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.equal(err.details.field, "kind");
          assert.deepEqual(err.details.allowed, ["task", "epic", "evolution"]);
          return true;
        },
      );
      assert.throws(
        () =>
          commands.createTask({
            projectId: "proj",
            title: "Epic review",
            kind: "epic",
            reviewOf: "PROJ-0001",
            actor: AGENT,
          }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "kind",
      );
      assert.equal(revision(db), before, "a refused create changes nothing");
    });
  });

  it("refuses to move a card between review and non-review kinds", async () => {
    await board(async ({ commands }) => {
      const original = deliveredOriginal(commands);
      const review = reviewOf(commands, original);
      const plain = commands.createTask({ projectId: "proj", title: "Plain", actor: AGENT });

      assert.throws(
        () => commands.updateTask({ id: review.id, patch: { kind: "task" }, actor: AGENT }),
        (err) => err.code === "REVIEW_OF_IMMUTABLE" && err.details.field === "kind",
        "review → task is refused",
      );
      assert.throws(
        () => commands.updateTask({ id: plain.id, patch: { kind: "review" }, actor: AGENT }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "kind",
        "task → review is refused: only review_of creates a review",
      );
      assert.equal(commands.getTask({ id: review.id }).kind, "review");
      assert.equal(commands.getTask({ id: plain.id }).kind, "task");
    });
  });

  it("reads kind=task/epic/review literally, and role stays review", async () => {
    await board(async ({ commands }) => {
      const original = deliveredOriginal(commands);
      const review = reviewOf(commands, original);
      const task = commands.createTask({ projectId: "proj", title: "Task", actor: AGENT });
      const epic = commands.createTask({ projectId: "proj", title: "Epic", kind: "epic", actor: AGENT });

      const ids = (filter) => commands.listTasks({ projectId: "proj", ...filter }).map((card) => card.id);
      assert.deepEqual(new Set(ids({ kind: "review" })), new Set([review.id]));
      assert.deepEqual(new Set(ids({ kind: "epic" })), new Set([epic.id]));
      assert.equal(ids({ kind: "task" }).includes(review.id), false, "kind=task no longer returns a review");
      assert.deepEqual(new Set(ids({ kind: "task" })), new Set([original.id, task.id]));
    });
  });
});

describe("commands/tasks — an epic with children cannot be downgraded", () => {
  it("refuses the downgrade through the service and writes nothing", async () => {
    await board(async ({ db, commands }) => {
      const epic = commands.createTask({ projectId: "proj", title: "Epic", kind: "epic", actor: AGENT });
      const child = commands.createTask({ projectId: "proj", title: "Child", actor: AGENT });
      commands.addRelation({ type: "parent", source: epic.id, target: child.id, actor: AGENT });

      const before = revision(db);
      assert.throws(() => commands.updateTask({ id: epic.id, patch: { kind: "task" }, actor: AGENT }), (err) => {
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.equal(err.http, 400);
        assert.equal(err.details.field, "kind");
        assert.equal(err.details.children, 1);
        assert.match(err.message, /children/);
        return true;
      });
      assert.equal(revision(db), before, "a refused downgrade changes nothing");
      assert.equal(commands.getTask({ id: epic.id }).kind, "epic");
    });
  });

  it("still lets a task upgrade to epic, and a childless epic downgrade", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Task", actor: AGENT });
      const upgraded = commands.updateTask({ id: task.id, patch: { kind: "epic" }, actor: AGENT });
      assert.equal(upgraded.kind, "epic");

      const downgraded = commands.updateTask({ id: task.id, patch: { kind: "task" }, actor: AGENT });
      assert.equal(downgraded.kind, "task", "no children, so the downgrade is free");
    });
  });
});

describe("commands/tasks — promoting a card into an epic (the container protocol)", () => {
  // The board skill teaches this order for a card that turns out to hold several
  // deliverables: promote it, split it into children, close it with a rollup
  // report. Since 0024 the container needs no parking move to be closable — an
  // epic's `todo` row carries `in_review`, the one pair in
  // `EPIC_ONLY_TRANSITIONS` — so what is asserted here is the *new* set of
  // refusals: the container is still never claimed, and a `task` in `todo` still
  // cannot skip the work cycle into review. Widening the machine again (or
  // narrowing it) means coming back here and re-teaching the skill.
  const linusTask = (commands, extra = {}) =>
    commands.createTask({ projectId: "proj", title: "For linus", assignee: "linus", assigneeKind: "agent", actor: AGENT, ...extra });

  it("promotes in place: the kind changes and nothing else does", async () => {
    await board(async ({ db, commands }) => {
      const task = linusTask(commands);
      const claimed = commands.claim({ id: task.id, actor: AGENT }).task;
      assert.match(task.idem, /^task \| linus/, "the key's first slot is the kind at create time");

      const promoted = commands.updateTask({ id: task.id, patch: { kind: "epic" }, actor: AGENT });

      assert.equal(promoted.kind, "epic");
      assert.equal(promoted.status, "in_progress", "a patch is not a move");
      assert.equal(promoted.claimedBy, claimed.claimedBy, "the execution claim rides along");
      assert.equal(promoted.deliveryRound, claimed.deliveryRound, "no delivery-round bump");
      assert.equal(promoted.idem, task.idem, "frozen at create; a promotion does not rewrite it");
      assert.equal(promoted.version, claimed.version + 1);
      assert.deepEqual(activitiesFor(db, task.id), ["task_created", "task_claimed", "task_updated"]);
      const last = db
        .prepare("SELECT changes_json FROM task_activities WHERE task_id = ? ORDER BY id DESC LIMIT 1")
        .get(task.id);
      assert.deepEqual(JSON.parse(last.changes_json).fields, ["kind"], "a promotion carries no prose");
    });
  });

  it("has no exit from todo other than the epic's own — and the claim gate still holds", async () => {
    await board(async ({ commands }) => {
      const epic = linusTask(commands, { kind: "epic" });

      // The half that is product semantics and must not have moved: an epic is a
      // container, so it is never claimed and never offered by the poll.
      assert.throws(
        () => commands.moveStatus({ id: epic.id, to: "in_progress", actor: AGENT }),
        (err) => {
          assert.equal(err.code, "not_claimable");
          assert.equal(err.http, 409);
          return true;
        },
      );
      assert.deepEqual(commands.listCandidates({ assignee: "linus" }), [], "the poll never offers a container");

      // The half that was the dead end: the row is `todo`'s plus `in_review`.
      assert.throws(
        () => commands.moveStatus({ id: epic.id, to: "done", actor: AGENT }),
        (err) => {
          assert.equal(err.code, "INVALID_TRANSITION");
          assert.deepEqual(err.details.allowed, ["backlog", "in_progress", "blocked", "canceled", "in_review"]);
          return true;
        },
        "the overlay adds a delivery, not a shortcut to done",
      );
      assert.equal(commands.canMove({ taskId: epic.id, to: "in_review" }).reason, "ROLLUP_REQUIRED", "and not without a rollup");
      assert.equal(commands.canMove({ taskId: epic.id, to: "backlog" }).ok, true);
    });
  });

  it("refuses to deliver an empty epic — there is nothing to roll up", async () => {
    await board(async ({ db, commands }) => {
      const epic = linusTask(commands, { kind: "epic" });
      assert.equal(epic.status, "todo", "which is where `issue create --kind epic` puts a container");

      // 0033 — a container's delivery evidence is its children. An empty one has
      // no children to stand a rollup on, so it is refused like `assessClose`'s
      // `empty_epic`: cancel it or give it work.
      assert.throws(
        () => commands.deliver({ taskId: epic.id, report: report(), actor: AGENT }),
        (err) => {
          assert.equal(err.code, "ROLLUP_STALE");
          assert.equal(err.details.childCount, 0);
          return true;
        },
      );
      assert.equal(commands.getTask({ id: epic.id }).status, "todo", "a refused delivery writes nothing");
      assert.deepEqual(activitiesFor(db, epic.id), ["task_created"]);
    });
  });

  it("refuses the same move for a `task`, and for an epic with no report", async () => {
    await board(async ({ commands }) => {
      const task = linusTask(commands);
      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT }),
        (err) => {
          assert.equal(err.code, "INVALID_TRANSITION");
          assert.deepEqual(err.details.allowed, ["backlog", "in_progress", "blocked", "canceled"]);
          return true;
        },
        "a task still cannot reach review without being worked",
      );

      // 0033 — the kind dimension *is* the gate now: an epic owes a rollup, and
      // is told how to write one (the template lists the children).
      const epic = linusTask(commands, { kind: "epic", allowDup: true });
      assert.throws(
        () => commands.moveStatus({ id: epic.id, to: "in_review", actor: AGENT }),
        (err) => {
          assert.equal(err.code, "ROLLUP_REQUIRED");
          assert.match(err.hint?.command ?? "", /^taskctl report template /);
          assert.deepEqual(err.details.allowed, undefined, "a gate refusal is not a whitelist refusal");
          return true;
        },
      );
      // ...and a waiver cannot stand in for a container's evidence.
      assert.throws(
        () =>
          commands.moveStatus({
            id: epic.id,
            to: "in_review",
            actor: AGENT,
            noReport: true,
            reason: "rollup in the children",
          }),
        (err) => err.code === "ROLLUP_REQUIRED",
      );
    });
  });

  it("keeps the old `blocked/dependency` parking legal — a container may still wait", async () => {
    await board(async ({ commands }) => {
      const epic = linusTask(commands, { kind: "epic" });
      const parked = commands.moveStatus({ id: epic.id, to: "blocked", blockedReason: "dependency", actor: AGENT });
      assert.equal(parked.status, "blocked");
      assert.equal(parked.blockedReason, "dependency");
    });
  });

  it("lets an epic parent children — but not a card still typed `task`", async () => {
    await board(async ({ repos, commands }) => {
      const container = linusTask(commands, { title: "Container to be" });
      const child = linusTask(commands, { title: "Child", allowDup: true });

      assert.throws(
        () => commands.addRelation({ type: "parent", source: container.id, target: child.id, actor: AGENT }),
        (err) => {
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.equal(err.details.field, "kind");
          return true;
        },
        "promote first: only an epic may be a parent",
      );

      commands.updateTask({ id: container.id, patch: { kind: "epic" }, actor: AGENT });
      commands.addRelation({ type: "parent", source: container.id, target: child.id, actor: AGENT });
      assert.deepEqual(repos.relations.listChildren(container.id).map((edge) => edge.target), [child.id]);
    });
  });

  it("refuses a promoted-but-childless container from its park, too", async () => {
    await board(async ({ db, commands }) => {
      const container = linusTask(commands);
      commands.updateTask({ id: container.id, patch: { kind: "epic" }, actor: AGENT });
      commands.moveStatus({ id: container.id, to: "blocked", blockedReason: "dependency", actor: AGENT });

      // 0033 — the blocked → in_review repair edge still exists, but a container
      // without children has no rollup to deliver; the refusal is the same one
      // an empty epic gets from `todo`.
      assert.throws(
        () => commands.deliver({ taskId: container.id, report: report(), actor: AGENT }),
        (err) => err.code === "ROLLUP_STALE",
      );
      assert.equal(commands.getTask({ id: container.id }).status, "blocked");
      assert.equal(db.prepare("SELECT count(*) AS c FROM task_reports WHERE task_id = ?").get(container.id).c, 0);
      assert.deepEqual(activitiesFor(db, container.id), ["task_created", "task_updated", "task_moved"]);
    });
  });
});

describe("commands/tasks — the container rollup (a container closes itself)", () => {
  // The board closes an epic when its **last** child reaches `done`: one
  // transaction, a system-authored rollup report, and the container lands in
  // `in_review` for a human to accept. `done` stays a human's, so acceptance
  // gates the tree from the bottom up.
  const linusTask = (commands, extra = {}) =>
    commands.createTask({
      projectId: "proj",
      title: "Child",
      assignee: "linus",
      assigneeKind: "agent",
      // 0038 — a child is the agent's to close unless the creator says otherwise.
      acceptanceMode: "off",
      actor: AGENT,
      ...extra,
    });

  const epicWith = (commands, children) => {
    const epic = commands.createTask({ projectId: "proj", title: "Container", kind: "epic", actor: AGENT });
    for (const child of children) {
      commands.addRelation({ type: "parent", source: epic.id, target: child.id, actor: AGENT });
    }
    return epic;
  };

  /**
   * Walk a child to `done` the way the board allows: claim, deliver, accept.
   *
   * A child card is accepted by a **non-human** writer under every policy —
   * humans close top-level originals only — so the acceptance step is the agent
   * that did the work, not the human who later accepts the container.
   */
  const finish = (commands, task, sha, acceptActor = AGENT) => {
    commands.claim({ id: task.id, actor: AGENT });
    commands.deliver({ taskId: task.id, report: report({ evidence: [{ kind: "commit", sha }] }), actor: AGENT });
    return commands.moveStatus({ id: task.id, to: "done", actor: acceptActor });
  };

  it("closes the container on the last child, with a system rollup report", async () => {
    await board(async ({ db, commands }) => {
      const one = linusTask(commands, { title: "One" });
      const two = linusTask(commands, { title: "Two", allowDup: true });
      const epic = epicWith(commands, [one, two]);

      finish(commands, one, "abc1234");
      assert.equal(
        commands.getTask({ id: epic.id }).status,
        "in_progress",
        "one child is not the whole set — but the container has started",
      );

      finish(commands, two, "def5678");
      const closed = commands.getTask({ id: epic.id });
      assert.equal(closed.status, "in_review");
      assert.equal(closed.deliveryRound, 1, "a first delivery, not a rework");

      const reports = db
        .prepare(
          "SELECT round, is_rollup, author_kind, acceptance_json, evidence_json FROM task_reports WHERE task_id = ?",
        )
        .all(epic.id);
      assert.equal(reports.length, 1, "the board wrote exactly one rollup report");
      assert.equal(reports[0].is_rollup, 1, "0033 — the board's report is the rollup");
      assert.equal(reports[0].author_kind, "system", "the board wrote it, not the last agent");
      assert.equal(reports[0].round, 1);
      const items = JSON.parse(reports[0].acceptance_json);
      assert.equal(items.length, 2, "one criterion per child");
      assert.deepEqual(
        items.map((item) => item.ref).sort(),
        [one.identifier, two.identifier].sort(),
        "each item names its child — the rollup gate joins on `ref`",
      );
      // The children's evidence, unioned and de-duplicated: the work happened
      // there, not in the container.
      assert.equal(JSON.parse(reports[0].evidence_json).length, 2);
      assert.deepEqual(activitiesFor(db, epic.id), [
        "task_created",
        "epic_auto_start",
        "comment_added",
        "task_delivered",
        "comment_added",
      ]);
      // The two comments are the container's own account: start (event) and
      // rollup (event), both authored by the board.
      // `rowid`, not `id`: comment ids are UUIDs, so the primary key is not
      // insertion order (the activity trail is what says what happened, but the
      // two notes are also read in the order the board wrote them).
      const notes = db
        .prepare("SELECT kind, author_kind, body FROM comments WHERE task_id = ? ORDER BY rowid")
        .all(epic.id);
      assert.equal(notes.length, 2);
      assert.deepEqual(
        notes.map((note) => note.kind),
        ["note", "note"],
      );
      assert.deepEqual(
        notes.map((note) => note.author_kind),
        ["system", "system"],
      );
      assert.match(notes[0].body, /^Auto-start \(event\): child PROJ-\d+ is in progress/);
      assert.match(
        notes[1].body,
        /^Auto-rollup \(event\): 2\/2 child card\(s\) terminal — 2 done \(PROJ-\d+, PROJ-\d+\), 0 canceled \(none\)/,
      );
      assert.match(notes[1].body, /awaiting acceptance/);
      assert.doesNotMatch(notes[1].body, /human acceptance/);
    });
  });

  it("waits while any child is unfinished", async () => {
    await board(async ({ db, commands }) => {
      const one = linusTask(commands, { title: "One" });
      const two = linusTask(commands, { title: "Two", allowDup: true });
      const epic = epicWith(commands, [one, two]);

      finish(commands, one, "abc1234");
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress");
      assert.equal(db.prepare("SELECT count(*) AS c FROM task_reports WHERE task_id = ?").get(epic.id).c, 0);
    });
  });

  it("closes with a canceled child and lists it — with its reason — in the rollup report", async () => {
    await board(async ({ db, commands }) => {
      const done = linusTask(commands, { title: "Done" });
      const canceled = linusTask(commands, { title: "Dropped", allowDup: true });
      const quiet = linusTask(commands, { title: "Silent drop", allowDup: true });
      const epic = epicWith(commands, [done, canceled, quiet]);
      for (const child of [canceled, quiet]) {
        commands.moveStatus({ id: child.id, to: "canceled", actor: AGENT });
      }
      commands.addComment({
        taskId: canceled.id,
        body: "Scope dropped by the operator; the third-party API was withdrawn.",
        kind: "change",
        actor: HUMAN,
      });

      finish(commands, done, "abc1234");
      assert.equal(
        commands.getTask({ id: epic.id }).status,
        "in_review",
        "canceled is terminal, so it does not hold the container open",
      );

      const stored = db
        .prepare("SELECT acceptance_json, evidence_json FROM task_reports WHERE task_id = ?")
        .get(epic.id);
      const acceptance = JSON.parse(stored.acceptance_json);
      assert.equal(acceptance.length, 3, "one criterion per child, every canceled child included");
      const doneLine = acceptance.find((item) => item.text.includes("Done"));
      const canceledLine = acceptance.find((item) => item.text.includes("Dropped"));
      const quietLine = acceptance.find((item) => item.text.includes("Silent drop"));
      assert.equal(doneLine.status, "met");
      assert.equal(canceledLine.status, "not_applicable", "a canceled child is not a met criterion");
      assert.match(
        canceledLine.note,
        /Scope dropped by the operator; the third-party API was withdrawn\./,
        "the cancellation reason comes from the card's own trail",
      );
      assert.equal(
        quietLine.note,
        "canceled: no reason recorded on the card",
        "a card with no comments says so instead of inventing a reason",
      );
      assert.equal(
        JSON.parse(stored.evidence_json).length,
        1,
        "the delivered child's evidence still stands the report up",
      );

      const [rollup] = db
        .prepare("SELECT body FROM comments WHERE task_id = ? AND body LIKE 'Auto-rollup%'")
        .all(epic.id);
      assert.match(rollup.body, /3\/3 child card\(s\) terminal — 1 done \(PROJ-\d+\), 2 canceled \(PROJ-\d+, PROJ-\d+\)/);
    });
  });

  it("closes when the last unfinished child is canceled — cancellation ends the set", async () => {
    await board(async ({ db, commands }) => {
      const done = linusTask(commands, { title: "Done" });
      const pending = linusTask(commands, { title: "Pending", allowDup: true });
      const epic = epicWith(commands, [done, pending]);

      finish(commands, done, "abc1234");
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress");

      commands.moveStatus({ id: pending.id, to: "canceled", actor: AGENT });
      assert.equal(
        commands.getTask({ id: epic.id }).status,
        "in_review",
        "a canceled child is terminal: with the done child, the set is complete",
      );
      assert.equal(db.prepare("SELECT count(*) AS c FROM task_reports WHERE task_id = ?").get(epic.id).c, 1);
    });
  });

  it("refuses an epic whose current round has only an unmarked report", async () => {
    await board(async ({ db, commands }) => {
      // A board that predates 0033: the child is done, the container is live,
      // and the round has a delivery report nobody marked as a rollup. Raw
      // inserts set the state the hooks would otherwise write for us.
      const child = insertTask(db, {
        id: "child-1",
        identifier: "PROJ-0098",
        title: "Child",
        status: "done",
      });
      const epic = insertTask(db, {
        id: "epic-1",
        identifier: "PROJ-0099",
        title: "Container",
        kind: "epic",
        status: "in_progress",
      });
      commands.addRelation({ type: "parent", source: epic, target: child, actor: AGENT });
      db.prepare(
        `INSERT INTO task_reports(task_id, round, conclusion, acceptance_json, evidence_json,
                                  author_kind, author_id, created_at, is_rollup)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, 0)`,
      ).run(
        epic,
        "rollup",
        JSON.stringify([{ text: "child done", status: "met", ref: "PROJ-0098" }]),
        JSON.stringify([{ kind: "path", path: "x" }]),
        "system",
        ensureActor(db, "Board", "system"),
        TS,
      );

      // The content even looks right; the *marker* is what the gate reads.
      assert.throws(
        () => commands.moveStatus({ id: epic, to: "in_review", actor: AGENT }),
        (err) => err.code === "ROLLUP_REQUIRED",
      );
    });
  });

  it("flags a stale rollup after a child is attached, without moving the epic", async () => {
    await board(async ({ commands }) => {
      const child = linusTask(commands, { title: "Child" });
      const epic = epicWith(commands, [child]);
      finish(commands, child, "abc1234");
      assert.equal(commands.getTask({ id: epic.id }).status, "in_review");

      const late = linusTask(commands, { title: "Late", allowDup: true });
      commands.addRelation({ type: "parent", source: epic.id, target: late.id, actor: AGENT });
      commands.moveStatus({ id: late.id, to: "canceled", actor: AGENT });

      // The sweep is read-only on an in_review epic: it names the gap and lets a
      // human (or a rework) decide.
      const plan = commands.reconcileContainers({ dryRun: true });
      const entry = plan.actions.find((candidate) => candidate.epic === epic.identifier);
      assert.deepEqual(
        { action: entry.action, reason: entry.reason },
        { action: "none", reason: "rollup_stale" },
      );
      assert.deepEqual(entry.blocking, [{ identifier: late.identifier, status: "missing" }]);
      assert.equal(commands.getTask({ id: epic.id }).status, "in_review");

      assert.throws(
        () => commands.moveStatus({ id: epic.id, to: "done", actor: HUMAN }),
        (err) => {
          assert.equal(err.code, "ROLLUP_STALE");
          assert.deepEqual(err.details.missingChildren, [late.identifier]);
          return true;
        },
      );
    });
  });

  it("does not close a container whose children were all canceled — nothing was delivered", async () => {
    await board(async ({ db, commands }) => {
      const one = linusTask(commands, { title: "One" });
      const two = linusTask(commands, { title: "Two", allowDup: true });
      const epic = epicWith(commands, [one, two]);
      for (const child of [one, two]) {
        commands.moveStatus({ id: child.id, to: "canceled", actor: AGENT });
      }

      assert.equal(commands.getTask({ id: epic.id }).status, "todo", "an empty delivery is not a delivery");

      const plan = commands.reconcileContainers({ dryRun: true });
      const entry = plan.actions.find((candidate) => candidate.epic === epic.identifier);
      assert.deepEqual(
        { action: entry.action, reason: entry.reason },
        { action: "none", reason: "no_child_done" },
      );
      assert.deepEqual(
        entry.blocking.map((child) => child.status),
        ["canceled", "canceled"],
        "the refusal names the children, not just 'not closeable'",
      );
      assert.equal(db.prepare("SELECT count(*) AS c FROM task_reports WHERE task_id = ?").get(epic.id).c, 0);
    });
  });

  it("cites one representative anchor per done child and stays under the cap", async () => {
    await board(async ({ db, commands }) => {
      // Seven children x 20 distinct commit anchors — the TP-0035 shape (86
      // anchors, over the 64 cap). The rollup does not union them: each child
      // contributes its one representative anchor, so the evidence list is
      // bounded by the fan-in cap, not by how much each child reported.
      const children = [];
      for (let c = 0; c < 7; c += 1) {
        const child = linusTask(commands, { title: `Bulk ${c}`, allowDup: true });
        commands.claim({ id: child.id, actor: AGENT });
        const evidence = Array.from({ length: 20 }, (_, i) => ({
          kind: "commit",
          sha: `${c}${String(i).padStart(6, "0")}`,
        }));
        commands.deliver({ taskId: child.id, report: report({ evidence }), actor: AGENT });
        children.push(child);
      }
      const epic = epicWith(commands, children);
      for (const child of children) {
        commands.moveStatus({ id: child.id, to: "done", actor: AGENT });
      }

      assert.equal(commands.getTask({ id: epic.id }).status, "in_review", "the container still closes");
      const row = db
        .prepare("SELECT conclusion, acceptance_json, evidence_json FROM task_reports WHERE task_id = ? AND is_rollup = 1")
        .get(epic.id);
      assert.equal(JSON.parse(row.evidence_json).length, 7, "one anchor per child, not 140");
      const items = JSON.parse(row.acceptance_json);
      assert.deepEqual(
        items.map((item) => item.note),
        items.map((_, index) => `evidence[${index + 1}] — this child's own delivery anchor`),
        "each done child cites its own anchor",
      );
      assert.match(row.conclusion, /7 of 7 done child\(ren\) cite a delivery anchor \(7 distinct\)/);
      assert.doesNotMatch(row.conclusion, /retained|anchor cap/);
    });
  });

  it("picks the strongest anchor per child and folds a shared anchor to one index", async () => {
    await board(async ({ db, commands }) => {
      const strong = linusTask(commands, { title: "Strong" });
      commands.claim({ id: strong.id, actor: AGENT });
      commands.deliver({
        taskId: strong.id,
        report: report({
          evidence: [
            { kind: "coverage", lines: 91 },
            { kind: "command", cmd: "npm test", exit_code: 0 },
            { kind: "commit", sha: "abc1234" },
          ],
        }),
        actor: AGENT,
      });
      const shared = linusTask(commands, { title: "Shared", allowDup: true });
      commands.claim({ id: shared.id, actor: AGENT });
      commands.deliver({ taskId: shared.id, report: report({ evidence: [{ kind: "commit", sha: "abc1234" }] }), actor: AGENT });

      const epic = epicWith(commands, [strong, shared]);
      commands.moveStatus({ id: strong.id, to: "done", actor: AGENT });
      commands.moveStatus({ id: shared.id, to: "done", actor: AGENT });

      const row = db
        .prepare("SELECT acceptance_json, evidence_json FROM task_reports WHERE task_id = ? AND is_rollup = 1")
        .get(epic.id);
      assert.deepEqual(JSON.parse(row.evidence_json), [{ kind: "commit", sha: "abc1234" }]);
      assert.deepEqual(
        JSON.parse(row.acceptance_json).map((item) => item.note),
        [
          "evidence[1] — this child's own delivery anchor",
          "evidence[1] — this child's own delivery anchor",
        ],
        "a shared anchor is one item both children cite",
      );
    });
  });

  it("closes with a no-report child and marks its line explicitly", async () => {
    await board(async ({ db, commands }) => {
      const delivered = linusTask(commands, { title: "Delivered" });
      const waived = linusTask(commands, { title: "Waived", allowDup: true });
      const epic = epicWith(commands, [delivered, waived]);
      finish(commands, delivered, "abc1234");
      commands.claim({ id: waived.id, actor: AGENT });
      commands.moveStatus({
        id: waived.id,
        to: "in_review",
        noReport: true,
        reason: "delivered under an audited waiver",
        actor: AGENT,
      });
      commands.moveStatus({ id: waived.id, to: "done", actor: AGENT });

      assert.equal(commands.getTask({ id: epic.id }).status, "in_review");
      const row = db
        .prepare("SELECT acceptance_json, evidence_json FROM task_reports WHERE task_id = ? AND is_rollup = 1")
        .get(epic.id);
      assert.equal(JSON.parse(row.evidence_json).length, 1);
      const byRef = new Map(JSON.parse(row.acceptance_json).map((item) => [item.ref, item]));
      assert.equal(byRef.get(delivered.identifier).note, "evidence[1] — this child's own delivery anchor");
      assert.equal(byRef.get(waived.identifier).note, ROLLUP_NO_EVIDENCE_NOTE);
    });
  });

  it("refuses a handwritten rollup that leaves a done child uncited", async () => {
    await board(async ({ commands }) => {
      const child = linusTask(commands, { title: "Child" });
      const epic = epicWith(commands, [child]);
      finish(commands, child, "abc1234");
      commands.moveStatus({ id: epic.id, to: "in_progress", actor: AGENT });

      assert.throws(
        () =>
          commands.deliver({
            taskId: epic.id,
            report: report({
              acceptance: [{ text: `${child.identifier} done`, status: "met", ref: child.identifier }],
            }),
            actor: AGENT,
          }),
        (err) => {
          assert.equal(err.code, "ROLLUP_STALE");
          assert.deepEqual(err.details.uncitedChildren, [{ ref: child.identifier, reason: "no_anchor" }]);
          return true;
        },
      );

      // The same rollup with the pointer is accepted.
      const delivered = commands.deliver({
        taskId: epic.id,
        report: report({
          acceptance: [
            {
              text: `${child.identifier} done`,
              status: "met",
              note: "evidence[1] — this child's own delivery anchor",
              ref: child.identifier,
            },
          ],
        }),
        actor: AGENT,
      });
      assert.equal(delivered.report.isRollup, true);
    });
  });

  it("names the unfinished child in the sweep report", async () => {
    await board(async ({ commands }) => {
      const done = linusTask(commands, { title: "Done" });
      const pending = linusTask(commands, { title: "Pending", allowDup: true });
      const epic = epicWith(commands, [done, pending]);
      finish(commands, done, "abc1234");
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress");

      const plan = commands.reconcileContainers({ dryRun: true });
      const entry = plan.actions.find((candidate) => candidate.epic === epic.identifier);
      assert.deepEqual(
        { action: entry.action, reason: entry.reason },
        { action: "none", reason: "children_unfinished" },
      );
      assert.deepEqual(entry.blocking, [{ identifier: pending.identifier, status: "todo" }]);
    });
  });

  it("leaves a card with no parent untouched", async () => {
    await board(async ({ db, commands }) => {
      const solo = linusTask(commands, { title: "Solo" });
      // A top-level card is the human's to accept (the child rule does not
      // apply); that is exactly what this case pins.
      finish(commands, solo, "abc1234", HUMAN);

      assert.deepEqual(activitiesFor(db, solo.id), ["task_created", "task_claimed", "task_delivered", "task_moved"]);
      assert.equal(db.prepare("SELECT count(*) AS c FROM task_reports").get().c, 1, "its own report, and nothing else");
    });
  });

  it("waits for a nested container to be accepted, then closes its parent", async () => {
    await board(async ({ commands }) => {
      const grand = linusTask(commands, { title: "Grandchild" });
      // An explicit off container: this case is about nested rollup timing, and
      // it closes the inner epic with a plain agent actor.
      const inner = commands.createTask({
        projectId: "proj",
        title: "Inner",
        kind: "epic",
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.addRelation({ type: "parent", source: inner.id, target: grand.id, actor: AGENT });
      const outer = commands.createTask({ projectId: "proj", title: "Outer", kind: "epic", actor: AGENT });
      commands.addRelation({ type: "parent", source: outer.id, target: inner.id, actor: AGENT });

      finish(commands, grand, "abc1234");
      assert.equal(commands.getTask({ id: inner.id }).status, "in_review", "the inner container rolls up");
      assert.equal(
        commands.getTask({ id: outer.id }).status,
        "in_progress",
        "the outer container started when its child did, but the inner one is not accepted",
      );

      // The inner container is a **child** of the outer one, so a non-human
      // accepts it — a human closes only the top-level card. Only then is the
      // outer one whole.
      commands.moveStatus({ id: inner.id, to: "done", actor: AGENT });
      assert.equal(commands.getTask({ id: outer.id }).status, "in_review");
    });
  });

  it("does not close a container whose children were all waived", async () => {
    await board(async ({ commands }) => {
      const one = linusTask(commands, { title: "One" });
      const two = linusTask(commands, { title: "Two", allowDup: true });
      const epic = epicWith(commands, [one, two]);
      for (const child of [one, two]) {
        commands.claim({ id: child.id, actor: AGENT });
        commands.moveStatus({
          id: child.id,
          to: "in_review",
          noReport: true,
          reason: "delivered under an audited waiver",
          actor: AGENT,
        });
        commands.moveStatus({ id: child.id, to: "done", actor: AGENT });
      }

      // No report of theirs to stand on: the container is left for a human
      // (started, because its children were worked, but not delivered).
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress");
      // The reconcile pass names the same refusal and every done child it
      // cannot stand on — never a bare "not closeable".
      const plan = commands.reconcileContainers({ dryRun: true });
      const entry = plan.actions.find((candidate) => candidate.epic === epic.identifier);
      assert.deepEqual(
        { action: entry.action, reason: entry.reason },
        { action: "none", reason: "no_delivery_evidence" },
      );
      assert.deepEqual(
        entry.blocking.map((child) => child.identifier),
        [one.identifier, two.identifier],
        "the blocking list names both done children",
      );
      // 0033 — the manual rollup must name every child; the children's own
      // waiver says nothing about the container.
      const manual = commands.deliver({
        taskId: epic.id,
        report: report({
          acceptance: [one, two].map((child) => ({
            text: `${child.identifier} done`,
            status: "met",
            // Both children were delivered under an audited waiver, so there is
            // no child anchor to cite — the explicit marker is the only honest
            // line, and the rollup gate accepts it.
            note: ROLLUP_NO_EVIDENCE_NOTE,
            ref: child.identifier,
          })),
        }),
        actor: AGENT,
      });
      assert.equal(manual.task.status, "in_review", "the manual path still works");
      assert.equal(manual.report.isRollup, true, "a report on an epic is its rollup");
    });
  });

  it("is idempotent: a closed container is not delivered twice", async () => {
    await board(async ({ db, commands, ctx, repos }) => {
      const child = linusTask(commands, { title: "Only" });
      const epic = epicWith(commands, [child]);
      finish(commands, child, "abc1234");
      assert.equal(commands.getTask({ id: epic.id }).status, "in_review");

      const before = db.prepare("SELECT count(*) AS c FROM task_reports WHERE task_id = ?").get(epic.id).c;
      assert.equal(advanceContainer(ctx, epic.id, ctx.now()), null, "already closed: nothing to do");
      assert.equal(db.prepare("SELECT count(*) AS c FROM task_reports WHERE task_id = ?").get(epic.id).c, before);
      assert.equal(repos.relations.listChildren(epic.id).length, 1);
    });
  });

  it("re-checks when the last unfinished child is detached", async () => {
    await board(async ({ repos, commands }) => {
      const done = linusTask(commands, { title: "Done" });
      const pending = linusTask(commands, { title: "Pending", allowDup: true });
      const epic = epicWith(commands, [done, pending]);
      finish(commands, done, "abc1234");
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress");

      const edge = repos.relations.listChildren(epic.id).find((relation) => relation.target === pending.id);
      commands.removeRelation({ relationId: edge.id, actor: AGENT });
      assert.equal(commands.getTask({ id: epic.id }).status, "in_review", "the remaining children are all done");
    });
  });
});

describe("commands/tasks — the container lifecycle (system start, notes, reconcile)", () => {
  // The A′ lifecycle: a child entering the work starts its container
  // (`todo → in_progress`, a *system* move — no claim), and the last child's
  // acceptance delivers it (`→ in_review`). Both transitions leave a system
  // note naming their source; `reconcileContainers` replays the rules for a
  // write that bypassed the hooks.
  const linusTask = (commands, extra = {}) =>
    commands.createTask({
      projectId: "proj",
      title: "Child",
      assignee: "linus",
      assigneeKind: "agent",
      // 0038 — a child is the agent's to close unless the creator says otherwise.
      acceptanceMode: "off",
      actor: AGENT,
      ...extra,
    });

  const epicWith = (commands, children) => {
    const epic = commands.createTask({ projectId: "proj", title: "Container", kind: "epic", actor: AGENT });
    for (const child of children) {
      commands.addRelation({ type: "parent", source: epic.id, target: child.id, actor: AGENT });
    }
    return epic;
  };

  const finish = (commands, task, sha) => {
    commands.claim({ id: task.id, actor: AGENT });
    commands.deliver({ taskId: task.id, report: report({ evidence: [{ kind: "commit", sha }] }), actor: AGENT });
    return commands.moveStatus({ id: task.id, to: "done", actor: HUMAN });
  };

  const notesFor = (db, taskId) =>
    db.prepare("SELECT body, kind, author_kind FROM comments WHERE task_id = ? ORDER BY rowid").all(taskId);

  it("starts the container when its first child enters the work — a system move, not a claim", async () => {
    await board(async ({ db, commands }) => {
      const child = linusTask(commands);
      const epic = epicWith(commands, [child]);
      assert.equal(epic.status, "todo");

      commands.claim({ id: child.id, actor: AGENT });

      const started = commands.getTask({ id: epic.id });
      assert.equal(started.status, "in_progress", "the container is live while a child works");
      assert.equal(started.claimedBy, null, "an epic is nobody's work card");
      assert.equal(started.claimedAt, null);
      assert.deepEqual(activitiesFor(db, epic.id), ["task_created", "epic_auto_start", "comment_added"]);

      const [note] = notesFor(db, epic.id);
      assert.equal(note.kind, "note");
      assert.equal(note.author_kind, "system", "the board wrote it");
      assert.match(note.body, /^Auto-start \(event\): child PROJ-\d+ is in progress; epic moved todo → in_progress at /);
    });
  });

  it("reads the auto-started epic as a designed state, never as I2 corruption", async () => {
    // T-20261018-060214. The container's `in_progress` has `claimed_by = NULL`
    // by design (`startContainer`): an epic is nobody's work card. The I2
    // corrupt-state report is about *work* cards that lost their holder, so a
    // container must not be reported as corrupt by any of the three readers:
    // the read itself, the heartbeat, and the claim decision.
    await board(async ({ commands }) => {
      const child = linusTask(commands);
      const epic = epicWith(commands, [child]);
      commands.claim({ id: child.id, actor: AGENT });

      const started = commands.getTask({ id: epic.id });
      assert.equal(started.status, "in_progress");
      assert.equal(started.claimedBy, null);
      assert.equal(started.kind, "epic");

      assert.throws(
        () => commands.heartbeat({ id: epic.id, actor: AGENT }),
        (err) => {
          assert.notEqual(err.code, "EXECUTION_STATE_CORRUPT", "an unowned epic is designed, not corrupt");
          assert.equal(err.code, "INVALID_TRANSITION", "there is no claim to pulse");
          return true;
        },
      );

      assert.throws(
        () => commands.claim({ id: epic.id, actor: AGENT }),
        (err) => {
          assert.notEqual(err.code, "EXECUTION_STATE_CORRUPT", "an unowned epic is designed, not corrupt");
          assert.equal(err.code, "not_claimable", "the epic refusal is the same in every status");
          return true;
        },
      );
    });
  });

  it("starts it once: a second child's claim writes no second note", async () => {
    await board(async ({ db, commands }) => {
      const one = linusTask(commands, { title: "One" });
      const two = linusTask(commands, { title: "Two", allowDup: true });
      const epic = epicWith(commands, [one, two]);

      commands.claim({ id: one.id, actor: AGENT });
      commands.claim({ id: two.id, actor: AGENT });

      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress");
      assert.equal(notesFor(db, epic.id).length, 1, "the start is recorded once");
      assert.deepEqual(activitiesFor(db, epic.id), ["task_created", "epic_auto_start", "comment_added"]);
    });
  });

  it("starts the container on a rework back into the work, not only on a claim", async () => {
    await board(async ({ commands }) => {
      const child = linusTask(commands);
      const epic = epicWith(commands, [child]);
      // `todo → blocked` proves no work happened, so it does not start the epic.
      commands.moveStatus({ id: child.id, to: "blocked", actor: AGENT });
      assert.equal(commands.getTask({ id: epic.id }).status, "todo");

      commands.moveStatus({ id: child.id, to: "in_progress", actor: AGENT });
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress");
    });
  });

  it("reconciles a child attached after it finished — dry run writes nothing, the sweep closes once", async () => {
    await board(async ({ db, commands }) => {
      const child = linusTask(commands);
      finish(commands, child, "abc1234");
      const epic = epicWith(commands, [child]); // attached after the fact: addRelation fires no hook
      assert.equal(commands.getTask({ id: epic.id }).status, "todo");

      const plan = commands.reconcileContainers({ dryRun: true });
      const planned = plan.actions.find((entry) => entry.epic === epic.identifier);
      assert.deepEqual({ action: planned.action, reason: planned.reason }, {
        action: "close",
        reason: "all_children_terminal",
      });
      assert.equal(commands.getTask({ id: epic.id }).status, "todo", "a dry run writes nothing");
      assert.equal(db.prepare("SELECT count(*) AS c FROM task_reports WHERE task_id = ?").get(epic.id).c, 0);
      assert.equal(notesFor(db, epic.id).length, 0);
      assert.deepEqual(activitiesFor(db, epic.id), ["task_created"]);

      const applied = commands.reconcileContainers({});
      assert.equal(applied.actions.find((entry) => entry.epic === epic.identifier).action, "close");
      assert.equal(commands.getTask({ id: epic.id }).status, "in_review");
      const [note] = notesFor(db, epic.id);
      assert.match(note.body, /^Auto-rollup \(sweep\): 1\/1 child card\(s\) terminal — 1 done \(PROJ-\d+\), 0 canceled \(none\)/);

      const roundAfterClose = commands.getTask({ id: epic.id }).deliveryRound;
      const again = commands.reconcileContainers({});
      const againEntry = again.actions.find((entry) => entry.epic === epic.identifier);
      assert.deepEqual({ action: againEntry.action, reason: againEntry.reason }, {
        action: "none",
        reason: "awaiting_acceptance",
      });
      assert.equal(db.prepare("SELECT count(*) AS c FROM task_reports WHERE task_id = ?").get(epic.id).c, 1);
      assert.equal(
        commands.getTask({ id: epic.id }).deliveryRound,
        roundAfterClose,
        "a container already in_review is a no-op: no second round",
      );
      assert.equal(notesFor(db, epic.id).length, 1, "a second sweep writes no duplicate note");
    });
  });

  it("reconciles a child attached after it started — the sweep starts the container", async () => {
    await board(async ({ db, commands }) => {
      const child = linusTask(commands);
      commands.claim({ id: child.id, actor: AGENT });
      const epic = epicWith(commands, [child]);
      assert.equal(commands.getTask({ id: epic.id }).status, "todo");

      const plan = commands.reconcileContainers({ dryRun: true });
      assert.equal(plan.actions.find((entry) => entry.epic === epic.identifier).action, "start");
      assert.equal(commands.getTask({ id: epic.id }).status, "todo");

      commands.reconcileContainers({});
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress");
      assert.equal(commands.getTask({ id: epic.id }).claimedBy, null);
      const [note] = notesFor(db, epic.id);
      assert.match(note.body, /^Auto-start \(sweep\): child PROJ-\d+ is in progress; epic moved todo → in_progress at /);
    });
  });

  it("never closes an empty epic on its own", async () => {
    await board(async ({ commands, ctx }) => {
      const epic = commands.createTask({ projectId: "proj", title: "Empty container", kind: "epic", actor: AGENT });
      assert.equal(advanceContainer(ctx, epic.id, ctx.now()), null, "an empty epic has no basis for a rollup");

      const plan = commands.reconcileContainers({ dryRun: true });
      const entry = plan.actions.find((candidate) => candidate.epic === epic.identifier);
      assert.deepEqual({ action: entry.action, reason: entry.reason }, {
        action: "none",
        reason: "empty_epic",
      });
      commands.reconcileContainers({});
      assert.equal(commands.getTask({ id: epic.id }).status, "todo", "the sweep leaves it exactly where it was");
    });
  });

  it("does not start a container for a child that only went blocked", async () => {
    await board(async ({ commands }) => {
      const child = linusTask(commands);
      const epic = epicWith(commands, [child]);
      commands.moveStatus({ id: child.id, to: "blocked", actor: AGENT });

      const plan = commands.reconcileContainers({ dryRun: true });
      const entry = plan.actions.find((candidate) => candidate.epic === epic.identifier);
      assert.deepEqual({ action: entry.action, reason: entry.reason }, {
        action: "none",
        reason: "no_child_started",
      });
    });
  });

  it("closes once when the last child is written twice — the second write loses on the terminal guard", async () => {
    await board(async ({ db, commands }) => {
      const one = linusTask(commands, { title: "One" });
      const two = linusTask(commands, { title: "Two", allowDup: true });
      const epic = epicWith(commands, [one, two]);
      for (const child of [one, two]) {
        commands.claim({ id: child.id, actor: AGENT });
        commands.deliver({ taskId: child.id, report: report(), actor: AGENT });
      }

      commands.moveStatus({ id: one.id, to: "done", actor: AGENT });
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress", "one of two is not the set");

      commands.moveStatus({ id: two.id, to: "done", actor: AGENT });
      // The racing second write targets a card the first one already finished.
      assert.throws(
        () => commands.moveStatus({ id: two.id, to: "done", actor: AGENT }),
        (err) => err.code === "TERMINAL_STATE",
      );

      assert.equal(commands.getTask({ id: epic.id }).status, "in_review");
      assert.equal(db.prepare("SELECT count(*) AS c FROM task_reports WHERE task_id = ?").get(epic.id).c, 1, "exactly one rollup");
      const notes = notesFor(db, epic.id);
      assert.equal(notes.length, 2, "one start note and one closure note");
      assert.match(notes[1].body, /^Auto-rollup \(event\): 2\/2 child card\(s\) terminal/);
    });
  });
});

describe("commands/tasks — the creation gate (S3)", () => {
  it("refuses creating any card in_progress", async () => {
    await board(async ({ commands }) => {
      assert.throws(
        () => commands.createTask({ projectId: "proj", title: "Born working", status: "in_progress", actor: AGENT }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "status",
      );
    });
  });

  it("refuses creating an epic outside backlog/todo", async () => {
    await board(async ({ commands }) => {
      for (const status of ["in_progress", "in_review", "done", "canceled", "blocked"]) {
        assert.throws(
          () => commands.createTask({ projectId: "proj", title: `Born ${status}`, kind: "epic", status, actor: AGENT }),
          (err) => err.code === "VALIDATION_FAILED" && err.details.field === "status",
          status,
        );
      }
      const backlog = commands.createTask({ projectId: "proj", title: "Born backlog", kind: "epic", status: "backlog", actor: AGENT });
      const todo = commands.createTask({ projectId: "proj", title: "Born todo", kind: "epic", actor: AGENT });
      assert.deepEqual([backlog.status, todo.status], ["backlog", "todo"]);
    });
  });
});

describe("commands/tasks — claim and heartbeat", () => {
  it("claims, reuses and refuses exactly as the policy says", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      // The claimant is already a dictionary entry, so the claim below costs the
      // task and its audit row and nothing else. (A claim by a *new* actor also
      // creates its `actors` row — one more revision — which 0020's own test pins.)
      ensureActor(db, "linus");
      const before = revision(db);

      const claimed = commands.claim({ id: task.id, actor: AGENT });
      assert.equal(claimed.reused, false);
      assert.equal(claimed.task.status, "in_progress");
      assert.equal(actorName(db, claimed.task.claimedBy), "linus");
      assert.equal(revision(db), before + 2, "claim + audit row");
      // (No third bump: the claim resolves the already-known actor read-only.)
      assert.deepEqual(activitiesFor(db, task.id), ["task_created", "task_claimed"]);

      const again = commands.claim({ id: task.id, actor: AGENT });
      assert.equal(again.reused, true, "the same actor keeps its claim");
      assert.equal(revision(db), before + 2, "reusing is not a write");
      assert.deepEqual(activitiesFor(db, task.id), ["task_created", "task_claimed"]);

      assert.throws(() => commands.claim({ id: task.id, actor: HUMAN }), (err) => {
        assert.equal(err.code, "EXECUTION_ACTIVE");
        assert.equal(err.http, 409);
        // Phase 7 — the refusal names the holder, not their actor id.
        assert.match(err.message, /linus/);
        assert.doesNotMatch(err.message, /[0-9a-f]{8}-[0-9a-f]{4}/, "…and not the holder's uuid");
        return true;
      });
      assert.throws(() => commands.claim({ id: "nope", actor: AGENT }), (err) => err.code === "NOT_FOUND");
      assert.equal(revision(db), before + 2);
    });
  });

  it("records the claimant as the assignee of a public-pool card and never overwrites a route", async () => {
    await board(async ({ db, commands }) => {
      ensureActor(db, "linus");

      const open = commands.createTask({ projectId: "proj", title: "Open pool", actor: AGENT });
      assert.equal(open.assigneeId, null, "created unassigned: the public pool");
      const claimed = commands.claim({ id: open.id, actor: AGENT });
      assert.equal(actorName(db, claimed.task.assigneeId), "linus");
      assert.equal(claimed.task.assigneeKind, "agent");

      // Routed elsewhere: a steal records the executor, and the route stands.
      const routed = commands.createTask({
        projectId: "proj",
        title: "Routed",
        assignee: "terry",
        assigneeKind: "agent",
        actor: AGENT,
      });
      const taken = commands.claim({ id: routed.id, actor: AGENT, allowSteal: true, reason: "pool backfill test" });
      assert.equal(taken.stole, true);
      assert.equal(taken.task.assigneeId, routed.assigneeId, "the route is not rewritten by the thief");
    });
  });

  it("takes over a stale claim and only the holder may pulse it", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });

      // Rewind the heartbeat by hand — the clock is the only thing that ages it.
      db.prepare("UPDATE tasks SET heartbeat_at = ? WHERE id = ?").run("2026-10-01T00:00:00.000Z", task.id);

      // A non-assignee's >6h takeover is an override of the route, so it says
      // why — the same audited escape hatch a first claim uses.
      const stolen = commands.claim({
        id: task.id,
        actor: HUMAN,
        allowSteal: true,
        reason: "linus is gone for the day",
      });
      assert.equal(stolen.stole, true);
      assert.equal(actorName(db, stolen.task.claimedBy), "Terry");

      const after = revision(db);
      const pulsed = commands.heartbeat({ id: task.id, actor: HUMAN });
      assert.equal(pulsed.heartbeatAt !== null, true);
      assert.equal(pulsed.status, "in_progress");
      assert.equal(revision(db), after + 2);

      assert.throws(() => commands.heartbeat({ id: task.id, actor: AGENT }), (err) => {
        assert.equal(err.code, "EXECUTION_ACTIVE");
        // Phase 7 — the refusal names the holder ("Terry"), and does *not* also
        // print their actor id: the message went through `describeHolder`.
        assert.match(err.message, /Terry/);
        const holderId = db.prepare("SELECT claimed_by FROM tasks WHERE id = ?").get(task.id).claimed_by;
        assert.ok(!err.message.includes(holderId), `message must not carry the id: ${err.message}`);
        return true;
      });
    });
  });

  it("re-checks the dependency graph only when `checkBlockers` asks", async () => {
    await board(async ({ db, commands }) => {
      // Two cards with an open `blocks` predecessor, and one whose predecessor
      // is already done — the same read, two answers.
      insertTask(db, { id: "blocker-open", identifier: "PROJ-0090", title: "Blocker (open)" });
      const trusted = commands.createTask({ projectId: "proj", title: "Trusted", actor: AGENT });
      const guarded = commands.createTask({ projectId: "proj", title: "Guarded", actor: AGENT });
      commands.addRelation({ type: "blocks", source: "PROJ-0090", target: trusted.identifier, actor: AGENT });
      commands.addRelation({ type: "blocks", source: "PROJ-0090", target: guarded.identifier, actor: AGENT });

      // The default claim is unchanged: the poll withholds blocked cards, and
      // `issue move … in_progress` stays the caller's own responsibility.
      assert.equal(commands.claim({ id: trusted.id, actor: AGENT }).task.status, "in_progress");

      const before = revision(db);
      assert.throws(
        () => commands.claim({ id: guarded.id, actor: AGENT, checkBlockers: true }),
        (err) => {
          assert.equal(err.code, "BLOCKED_BY_PREDECESSOR");
          assert.equal(err.http, 409);
          assert.deepEqual(
            err.details.blockers.map((entry) => entry.identifier),
            ["PROJ-0090"],
          );
          return true;
        },
      );
      assert.equal(revision(db), before, "a refused claim writes nothing");
      assert.equal(commands.getTask({ id: guarded.id }).status, "todo");

      // A predecessor that is already done is not a blocker.
      insertTask(db, { id: "blocker-done", identifier: "PROJ-0091", title: "Blocker (done)", status: "done" });
      const ready = commands.createTask({ projectId: "proj", title: "Ready", actor: AGENT });
      commands.addRelation({ type: "blocks", source: "PROJ-0091", target: ready.identifier, actor: AGENT });
      assert.equal(commands.claim({ id: ready.id, actor: AGENT, checkBlockers: true }).task.status, "in_progress");
    });
  });

  it("reports a corrupt execution state instead of guesswork (I2)", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      db.prepare("UPDATE tasks SET claimed_by = NULL WHERE id = ?").run(task.id);

      assert.throws(() => commands.heartbeat({ id: task.id, actor: AGENT }), (err) => {
        assert.equal(err.code, "EXECUTION_STATE_CORRUPT");
        assert.equal(err.http, 500);
        return true;
      });
      assert.throws(
        () => commands.claim({ id: task.id, actor: AGENT }),
        (err) => err.code === "EXECUTION_STATE_CORRUPT",
      );
    });
  });

  it("supports explicit hold-while-waiting on heartbeat and clears it on exit from in_progress (TP-0862)", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Long gate wait", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });

      // Invalid waiting value is refused loudly (TS-13 / TS-22)
      assert.throws(
        () => commands.heartbeat({ id: task.id, actor: AGENT, waiting: "maybe" }),
        (err) => err.code === "VALIDATION_FAILED" && err.details?.field === "waiting",
      );
      // waitingReason without waiting=yes (and not already waiting) is refused
      assert.throws(
        () => commands.heartbeat({ id: task.id, actor: AGENT, waitingReason: "build running" }),
        (err) => err.code === "VALIDATION_FAILED" && err.details?.field === "waiting_reason",
      );

      // Enter waiting=yes with reason
      const held = commands.heartbeat({
        id: task.id,
        actor: AGENT,
        waiting: "yes",
        waitingReason: "waiting for CI gate",
      });
      assert.equal(held.status, "in_progress");
      assert.equal(held.meta.heartbeat_waiting, "yes");
      assert.equal(held.meta.heartbeat_waiting_reason, "waiting for CI gate");
      const firstSince = held.meta.heartbeat_waiting_since;
      assert.ok(typeof firstSince === "string" && firstSince.length > 0);

      // Plain heartbeat preserves waiting state and original waiting_since timestamp
      const pulsed = commands.heartbeat({ id: task.id, actor: AGENT });
      assert.equal(pulsed.meta.heartbeat_waiting, "yes");
      assert.equal(pulsed.meta.heartbeat_waiting_since, firstSince);
      assert.equal(pulsed.meta.heartbeat_waiting_reason, "waiting for CI gate");

      // Clearing via waiting="no" removes all waiting markers
      const cleared = commands.heartbeat({ id: task.id, actor: AGENT, waiting: "no" });
      assert.equal(cleared.meta.heartbeat_waiting, undefined);
      assert.equal(cleared.meta.heartbeat_waiting_since, undefined);
      assert.equal(cleared.meta.heartbeat_waiting_reason, undefined);

      // Re-entering waiting=yes then leaving in_progress (to todo) clears markers automatically
      commands.heartbeat({ id: task.id, actor: AGENT, waiting: true, waitingReason: "re-wait" });
      const released = commands.moveStatus({ id: task.id, to: "todo", actor: AGENT });
      assert.equal(released.status, "todo");
      assert.equal(released.meta.heartbeat_waiting, undefined);
      assert.equal(released.meta.heartbeat_waiting_since, undefined);
      assert.equal(released.meta.heartbeat_waiting_reason, undefined);
    });
  });

  it("clears heartbeat_waiting* markers on deliverReport (normal & waived), reject into round 2, and stealStaleClaim (TP-0862 R2)", async () => {
    await board(async ({ db, commands, repos }) => {
      // 1. Normal delivery (in_progress -> in_review) clears waiting markers so reject -> round 2 stays clean
      const normal = commands.createTask({ projectId: "proj", title: "Deliver clears waiting", actor: AGENT });
      commands.claim({ id: normal.id, actor: AGENT });
      const waitingNormal = commands.heartbeat({
        id: normal.id,
        actor: AGENT,
        waiting: "yes",
        waitingReason: "waiting for docker build",
      });
      assert.equal(waitingNormal.meta.heartbeat_waiting, "yes");

      const delivered = commands.deliver({
        taskId: normal.id,
        report: report(),
        actor: AGENT,
      });
      assert.equal(delivered.task.status, "in_review");
      assert.equal(delivered.task.meta.heartbeat_waiting, undefined);
      assert.equal(delivered.task.meta.heartbeat_waiting_since, undefined);
      assert.equal(delivered.task.meta.heartbeat_waiting_reason, undefined);

      // Reject back to in_progress (round 2): waiting markers must NOT survive into round 2
      const round2 = commands.moveStatus({ id: normal.id, to: "in_progress", actor: HUMAN });
      assert.equal(round2.status, "in_progress");
      assert.equal(round2.deliveryRound, 2);
      assert.equal(round2.meta.heartbeat_waiting, undefined);
      assert.equal(round2.meta.heartbeat_waiting_since, undefined);
      assert.equal(round2.meta.heartbeat_waiting_reason, undefined);

      // 2. Waived delivery (--no-report) also clears waiting markers atomically
      const waived = commands.createTask({
        projectId: "proj",
        title: "Waived deliver clears waiting",
        allowDup: true,
        actor: AGENT,
      });
      commands.claim({ id: waived.id, actor: AGENT });
      commands.heartbeat({
        id: waived.id,
        actor: AGENT,
        waiting: "yes",
        waitingReason: "waiting for waived check",
      });
      const deliveredWaived = commands.deliver({
        taskId: waived.id,
        noReport: true,
        reason: "waived delivery after long background build",
        actor: AGENT,
      });
      assert.equal(deliveredWaived.task.status, "in_review");
      assert.equal(deliveredWaived.task.meta.heartbeat_waiting, undefined);
      assert.equal(deliveredWaived.task.meta.heartbeat_waiting_since, undefined);
      assert.equal(deliveredWaived.task.meta.heartbeat_waiting_reason, undefined);

      // 3. Stale claim takeover (commands.claim -> stealStaleClaim) clears expired waiting markers instead of resetting the clock
      const stale = commands.createTask({
        projectId: "proj",
        title: "Stale waiting claim takeover",
        allowDup: true,
        actor: AGENT,
      });
      commands.claim({ id: stale.id, actor: AGENT });
      commands.heartbeat({
        id: stale.id,
        actor: AGENT,
        waiting: "yes",
        waitingReason: "silent background wait",
      });
      const expiredTs = "2026-01-01T00:00:00.000Z";
      db.prepare("UPDATE tasks SET claimed_at = ?, heartbeat_at = ? WHERE id = ?").run(
        expiredTs,
        expiredTs,
        stale.id,
      );
      const stolen = commands.claim({
        id: stale.id,
        actor: AGENT,
      });
      assert.equal(stolen.task.status, "in_progress");
      assert.equal(stolen.task.meta.heartbeat_waiting, undefined);
      assert.equal(stolen.task.meta.heartbeat_waiting_since, undefined);
      assert.equal(stolen.task.meta.heartbeat_waiting_reason, undefined);
    });
  });
});

describe("commands/tasks — the delivery gate (A7/V6)", () => {
  /** A task sitting in `in_progress`, ready to deliver. */
  async function inProgress(commands) {
    const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
    commands.claim({ id: task.id, actor: AGENT });
    return task;
  }

  it("1. refuses in_progress → in_review with no report at all", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const before = revision(db);

      assert.throws(() => commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT }), (err) => {
        assert.ok(err instanceof DomainError);
        assert.equal(err.code, "REPORT_REQUIRED");
        assert.equal(err.http, 422);
        assert.equal(err.details.round, 1);
        assert.deepEqual(err.details.existingRounds, []);
        assert.equal(err.hint.command, `taskctl issue deliver ${task.identifier} --report-file -`);
        return true;
      });
      assert.equal(revision(db), before, "a refused delivery writes nothing");
      assert.equal(commands.getTask({ id: task.id }).status, "in_progress");
      assert.equal(countRows(db, "task_reports"), 0);
    });
  });

  it("2. passes once the current round has a report, and records the round", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const { report: written } = commands.writeReport({ taskId: task.id, report: report(), actor: AGENT });

      const moved = commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT });
      assert.equal(moved.status, "in_review");
      assert.equal(moved.deliveryRound, 1, "review does not move the round");
      assert.equal(moved.reportLatestId, written.id);
      assert.equal(countRows(db, "task_reports"), 1);
    });
  });

  it("3. refuses a report from a previous round (F3)", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      commands.writeReport({ taskId: task.id, report: report(), actor: AGENT });
      commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT });
      const rework = commands.moveStatus({ id: task.id, to: "in_progress", actor: HUMAN });
      assert.equal(rework.deliveryRound, 2, "rework starts the second delivery attempt");

      assert.throws(() => commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT }), (err) => {
        assert.equal(err.code, "REPORT_REQUIRED");
        assert.equal(err.details.round, 2);
        assert.deepEqual(err.details.existingRounds, [1]);
        return true;
      });
      assert.equal(countRows(db, "task_reports"), 1);
    });
  });

  it("4. accepts round 2 once it has its own report, keeping round 1", async () => {
    await board(async ({ commands }) => {
      const task = await inProgress(commands);
      commands.writeReport({ taskId: task.id, report: report({ conclusion: "R1" }), actor: AGENT });
      commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT });
      commands.moveStatus({ id: task.id, to: "in_progress", actor: HUMAN });

      commands.writeReport({ taskId: task.id, report: report({ conclusion: "R2" }), actor: AGENT });
      const moved = commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT });
      assert.equal(moved.deliveryRound, 2);

      const reports = commands.listReports({ taskId: task.id });
      assert.deepEqual(reports.map((r) => [r.round, r.conclusion]), [
        [1, "R1"],
        [2, "R2"],
      ]);
      assert.equal(moved.reportLatestId, reports[1].id);
    });
  });

  it("5. refuses a report with the wrong shape, with precise issue paths", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const before = revision(db);

      assert.throws(
        () =>
          commands.writeReport({
            taskId: task.id,
            report: { conclusion: "  ", acceptance: [], evidence: [], author: AGENT },
            actor: AGENT,
          }),
        (err) => {
          assert.equal(err.code, "REPORT_INVALID");
          assert.equal(err.http, 422);
          assert.deepEqual(
            err.details.issues.map((issue) => issue.path),
            ["conclusion", "acceptance", "evidence"],
          );
          return true;
        },
      );
      assert.throws(
        () =>
          commands.writeReport({
            taskId: task.id,
            report: report({ acceptance: [{ text: "x", status: "partial" }] }),
            actor: AGENT,
          }),
        (err) => err.details.issues[0].path === "leftovers",
      );
      assert.throws(
        () =>
          commands.writeReport({
            taskId: task.id,
            report: report({ evidence: [{ kind: "command", cmd: "node --test" }] }),
            actor: AGENT,
          }),
        (err) => err.details.issues[0].path === "evidence[0].exit_code",
      );
      assert.throws(
        () => commands.writeReport({ taskId: task.id, report: report({ round: 2 }), actor: AGENT }),
        (err) => err.code === "REPORT_ROUND_MISMATCH",
      );

      assert.equal(countRows(db, "task_reports"), 0);
      assert.equal(revision(db), before, "a refused report writes nothing");
    });
  });

  it("6. refuses a report for somebody else's task", async () => {
    await board(async ({ commands }) => {
      const task = await inProgress(commands);
      const other = commands.createTask({ projectId: "proj", title: "Other", actor: AGENT });
      const { report: written } = commands.writeReport({ taskId: task.id, report: report(), actor: AGENT });

      assert.throws(
        () => commands.updateTask({ id: other.id, patch: { reportLatestId: written.id }, actor: AGENT }),
        (err) => err.code === "VALIDATION_FAILED",
        "report_latest_id is not a patchable field at all",
      );
    });
  });

  it("7. keeps reports append-only through the service", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      commands.writeReport({ taskId: task.id, report: report(), actor: AGENT });
      assert.throws(() => db.prepare("UPDATE task_reports SET conclusion = 'rewritten'").run(), (err) => {
        assert.equal(err.errcode, 1811);
        return true;
      });
      assert.throws(() => db.prepare("DELETE FROM task_reports").run(), (err) => err.errcode === 1811);
      assert.equal(commands.listReports({ taskId: task.id }).length, 1);
    });
  });

  it("8. deliver is atomic: a rejected report leaves the task untouched", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const before = revision(db);

      assert.throws(
        () => commands.deliver({ taskId: task.id, report: { conclusion: "" }, actor: AGENT }),
        (err) => {
          assert.equal(err.code, "REPORT_INVALID");
          return true;
        },
      );
      assert.equal(commands.getTask({ id: task.id }).status, "in_progress");
      assert.equal(countRows(db, "task_reports"), 0);
      assert.equal(revision(db), before, "nothing was written, so nothing bumped");

      const delivered = commands.deliver({ taskId: task.id, report: report(), actor: AGENT });
      assert.equal(delivered.task.status, "in_review");
      assert.equal(delivered.task.reportLatestId, delivered.report.id);
      assert.equal(delivered.task.deliveryRound, 1);
      assert.equal(countRows(db, "task_reports"), 1);
      assert.equal(activitiesFor(db, task.id).filter((e) => e === "task_delivered").length, 1);
    });
  });

  it("deliver refuses a task that could not reach in_review anyway", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      assert.throws(() => commands.deliver({ taskId: task.id, report: report(), actor: AGENT }), (err) => {
        assert.equal(err.code, "INVALID_TRANSITION");
        assert.equal(err.details.from, "todo");
        return true;
      });
    });
  });

  it("answers `canMove` without writing, for the UI", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const before = revision(db);
      const verdict = commands.canMove({ taskId: task.id, to: "in_review" });
      assert.equal(verdict.ok, false);
      assert.equal(verdict.reason, "REPORT_REQUIRED");
      assert.equal(verdict.hint.command.includes(task.identifier), true);

      assert.equal(commands.canMove({ taskId: task.id, to: "done" }).reason, "INVALID_TRANSITION");
      assert.equal(commands.canMove({ taskId: task.id, to: "blocked" }).ok, true);
      assert.equal(revision(db), before, "asking is free");
    });
  });
});

describe("commands/tasks — one move, one revision", () => {
  it("costs two bumps for a rework, not three (the nested round update is excluded)", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      commands.deliver({ taskId: task.id, report: report(), actor: AGENT });

      const before = revision(db);
      const reworked = commands.moveStatus({ id: task.id, to: "in_progress", actor: HUMAN });
      assert.equal(reworked.deliveryRound, 2);
      assert.equal(
        revision(db) - before,
        2,
        "the status move and its audit row — the nested delivery_round update must not bump",
      );
      assert.equal(reworked.status, "in_progress");
      assert.equal(actorName(db, reworked.claimedBy), "linus", "a rework does not drop the claim");
    });
  });

  it("costs two bumps for a reopen, not three (the bookkeeping is one UPDATE)", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Ship M1",
        acceptanceMode: "off",
        actor: AGENT,
        idem: "reopen-rev",
      });
      commands.claim({ id: task.id, actor: AGENT });
      commands.deliver({ taskId: task.id, report: report(), actor: AGENT });
      commands.moveStatus({ id: task.id, to: "done", actor: HUMAN });

      const before = revision(db);
      const reopened = commands.reopenStatus({ id: task.id, actor: HUMAN, reason: "rework requested" });
      assert.equal(reopened.deliveryRound, 2);
      assert.equal(
        revision(db) - before,
        2,
        "the status move and its audit row — clearing idem/archived_at must not add a revision",
      );
      assert.equal(reopened.status, "todo");
    });
  });
});

describe("commands/tasks — archive (I6)", () => {
  it("refuses before the window and archives after it without touching status", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Ship M1",
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.claim({ id: task.id, actor: AGENT });
      commands.deliver({ taskId: task.id, report: report(), actor: AGENT });
      commands.moveStatus({ id: task.id, to: "done", actor: HUMAN });

      assert.throws(() => commands.archive({ id: task.id, actor: HUMAN }), (err) => {
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.match(err.message, /can be archived from/);
        return true;
      });

      // Seven days later, on a clock we control.
      const later = "2026-10-16T00:00:00.000Z";
      db.prepare("UPDATE tasks SET status_changed_at = ? WHERE id = ?").run("2026-10-08T00:00:00.000Z", task.id);
      const ctx = createContext({ db, repos: createRepositories(db), clock: () => later });
      const commands2 = createCommands(ctx);
      const archived = commands2.archive({ id: task.id, actor: HUMAN });
      assert.equal(archived.archivedAt, later);
      assert.equal(archived.status, "done", "archiving never changes status");
      const row = db.prepare("SELECT changes_json FROM task_activities WHERE event = 'task_archived'").get();
      assert.equal(JSON.parse(row.changes_json).from, "done", "the trail names the status it left");
      assert.deepEqual(commands2.listTasks().map((t) => t.id), [], "archived tasks leave the default list");
      assert.equal(commands2.listTasks({ includeArchived: true }).length, 1);
    });
  });

  it("refuses to archive unfinished work", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      assert.throws(
        () => commands.archive({ id: task.id, actor: HUMAN, days: 0 }),
        (err) => err.code === "ARCHIVE_NOT_TERMINAL",
      );
    });
  });
});

describe("commands/tasks — terminal states", () => {
  /** A card delivered and accepted the normal way. */
  function doneTask(commands, overrides = {}) {
    const task = commands.createTask({
      projectId: "proj",
      title: "Ship M1",
      acceptanceMode: "off",
      actor: AGENT,
      ...overrides,
    });
    commands.claim({ id: task.id, actor: AGENT });
    commands.deliver({ taskId: task.id, report: report(), actor: AGENT });
    commands.moveStatus({ id: task.id, to: "done", actor: HUMAN });
    return task;
  }

  it("reopens done to todo with an audited reason, and starts a new round", async () => {
    await board(async ({ db, commands }) => {
      const task = doneTask(commands, { idem: "reopen-me" });
      assert.equal(commands.getTask({ id: task.id }).status, "done");
      commands.archive({ id: task.id, actor: HUMAN, days: 0 });
      assert.notEqual(commands.getTask({ id: task.id }).archivedAt, null, "precondition: archived");

      // No reason: refused before any write.
      const before = revision(db);
      assert.throws(() => commands.reopenStatus({ id: task.id, actor: HUMAN }), (err) => {
        assert.equal(err.code, "VALIDATION_FAILED");
        return true;
      });
      assert.equal(revision(db), before, "a refused reopen writes nothing");
      assert.equal(commands.getTask({ id: task.id }).status, "done");

      const reopened = commands.reopenStatus({
        id: task.id,
        actor: HUMAN,
        reason: "customer found a regression",
      });
      assert.equal(reopened.status, "todo");
      assert.equal(reopened.deliveryRound, 2, "a reopen starts a new delivery round");
      assert.equal(reopened.archivedAt, null, "the card returns to the board");
      assert.equal(reopened.idem, null, "the finished card's idempotency key is released");
      assert.deepEqual(activitiesFor(db, task.id).slice(-1), ["task_reopened"]);
      const row = db
        .prepare("SELECT changes_json FROM task_activities WHERE task_id = ? ORDER BY id DESC LIMIT 1")
        .get(task.id);
      const changes = JSON.parse(row.changes_json);
      assert.equal(changes.from, "done");
      assert.equal(changes.to, "todo");
      assert.equal(changes.reason, "customer found a regression");
      assert.equal(changes.deliveryRound, 2);
    });
  });

  it("reopens a canceled card the same way", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Abandoned", actor: AGENT });
      commands.moveStatus({ id: task.id, to: "canceled", actor: AGENT });
      const reopened = commands.reopenStatus({
        id: task.id,
        actor: AGENT,
        reason: "the customer changed their mind",
      });
      assert.equal(reopened.status, "todo");
      assert.equal(reopened.deliveryRound, 2);
    });
  });

  it("refuses to reopen a card that is not terminal", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Still open", actor: AGENT });
      assert.throws(
        () => commands.reopenStatus({ id: task.id, actor: HUMAN, reason: "not done yet" }),
        (err) => err.code === "INVALID_TRANSITION",
      );
    });
  });

  it("refuses to reopen a review card", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
      const review = commands.createTask({
        projectId: "proj",
        title: "Review it",
        actor: HUMAN,
        reviewOf: original.identifier,
        reviewRound: original.deliveryRound,
      });
      commands.claim({ id: review.id, actor: AGENT });
      commands.deliver({ taskId: review.id, report: report(), actor: AGENT });
      commands.moveStatus({ id: review.id, to: "done", actor: HUMAN });
      assert.throws(
        () => commands.reopenStatus({ id: review.id, actor: HUMAN, reason: "I want to reopen the review" }),
        (err) => err.code === "INVALID_TRANSITION",
      );
    });
  });

  it("does not let deliver become a reasonless reopen", async () => {
    await board(async ({ commands }) => {
      const task = doneTask(commands);
      assert.throws(
        () => commands.deliver({ taskId: task.id, report: report(), to: "todo", actor: AGENT }),
        (err) => err.code === "TERMINAL_STATE",
      );
      assert.equal(commands.getTask({ id: task.id }).status, "done");
    });
  });
});

describe("commands/tasks — claim accounting", () => {
  it("records who claimed it and when, from the injected clock", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      const claimed = commands.claim({ id: task.id, actor: AGENT });
      assert.equal(actorName(db, claimed.task.claimedBy), "linus");
      assert.equal(claimed.task.createdAt, TS2, "the clock drives every timestamp");
    }, { clock: () => TS2 });
  });
});

describe("commands/tasks — the audited waiver (M2 F-B1)", () => {
  const REASON = "hotfix: report follows in a change comment";

  /** A task sitting in `in_progress`, ready to deliver. */
  async function inProgress(commands) {
    const task = commands.createTask({ projectId: "proj", title: "Ship M2", actor: AGENT });
    commands.claim({ id: task.id, actor: AGENT });
    return task;
  }

  it("moves to in_review with no report, stamps the row and audits report_waived", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const before = revision(db);

      const moved = commands.moveStatus({
        id: task.id,
        to: "in_review",
        actor: AGENT,
        noReport: true,
        reason: REASON,
      });

      assert.equal(moved.status, "in_review");
      assert.equal(moved.reportLatestId, null, "no report was written");
      assert.equal(moved.reportWaiverRound, 1);
      assert.equal(moved.reportWaiverReason, REASON);
      assert.match(moved.reportWaivedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.equal(countRows(db, "task_reports"), 0);
      assert.deepEqual(activitiesFor(db, task.id), ["task_created", "task_claimed", "report_waived"]);
      const activity = db
        .prepare("SELECT changes_json FROM task_activities WHERE event = 'report_waived'")
        .get();
      assert.deepEqual(JSON.parse(activity.changes_json), {
        from: "in_progress",
        to: "in_review",
        round: 1,
        reason: REASON,
        deliveryRound: 1,
      });
      // One UPDATE (status + the three waiver columns) and one audit row.
      assert.equal(revision(db), before + 2, "the waiver columns must not cost a second bump");
    });
  });

  it("refuses a missing, blank or too-short reason, writing nothing", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const before = revision(db);

      for (const reason of [undefined, "", "   ", "short", "1234567"]) {
        assert.throws(
          () => commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT, noReport: true, reason }),
          (err) => {
            assert.equal(err.code, "VALIDATION_FAILED", JSON.stringify(reason));
            assert.equal(err.details.field, "reason");
            return true;
          },
        );
      }
      assert.equal(commands.getTask({ id: task.id }).status, "in_progress");
      assert.equal(countRows(db, "task_reports"), 0);
      assert.equal(revision(db), before, "a refused waiver changes nothing");
    });
  });

  it("is only valid on a move to in_review", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const before = revision(db);
      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "blocked", actor: AGENT, noReport: true, reason: REASON }),
        (err) => {
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.deepEqual(err.details.allowed, ["in_review"]);
          return true;
        },
      );
      assert.equal(commands.getTask({ id: task.id }).status, "in_progress");
      assert.equal(revision(db), before);
    });
  });

  it("is spent when the round moves on — like a report", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT, noReport: true, reason: REASON });

      // Rework: in_review → in_progress bumps the round to 2 and clears nothing.
      const rework = commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      assert.equal(rework.deliveryRound, 2);

      // A plain move still needs a report for round 2: the round-1 waiver is dead.
      assert.throws(() => commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT }), (err) => {
        assert.equal(err.code, "REPORT_REQUIRED");
        assert.equal(err.details.round, 2);
        assert.deepEqual(err.details.existingRounds, []);
        return true;
      });
      assert.equal(countRows(db, "task_reports"), 0);

      // A fresh waiver for round 2 works.
      const moved = commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT, noReport: true, reason: REASON });
      assert.equal(moved.reportWaiverRound, 2);
    });
  });

  it("deliver --no-report is the same thing, atomically, and refuses a report at the same time", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const before = revision(db);

      const result = commands.deliver({ taskId: task.id, actor: AGENT, noReport: true, reason: REASON });
      assert.equal(result.waived, true);
      assert.equal(result.report, null);
      assert.equal(result.task.status, "in_review");
      assert.equal(result.task.reportWaiverRound, 1);
      assert.equal(countRows(db, "task_reports"), 0);
      assert.equal(revision(db), before + 2);

      // Both at once is a usage error, not a silently picked winner.
      const other = await inProgress(commands);
      assert.throws(
        () => commands.deliver({ taskId: other.id, actor: AGENT, report: report(), noReport: true, reason: REASON }),
        (err) => {
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.deepEqual(err.details.fields, ["noReport", "report"]);
          return true;
        },
      );
      // And deliver with neither is a usage error too.
      assert.throws(() => commands.deliver({ taskId: other.id, actor: AGENT }), (err) => {
        assert.equal(err.code, "VALIDATION_FAILED");
        return true;
      });
    });
  });

  it("still prefers a report when one is available", async () => {
    await board(async ({ db, commands }) => {
      const task = await inProgress(commands);
      const delivered = commands.deliver({ taskId: task.id, report: report(), actor: AGENT });
      assert.equal(delivered.waived, false);
      assert.equal(delivered.task.reportWaiverRound, null, "the normal path is not marked waived");
      assert.equal(countRows(db, "task_reports"), 1);
      assert.deepEqual(activitiesFor(db, task.id), ["task_created", "task_claimed", "task_delivered"]);
    });
  });
});

describe("commands/tasks — acceptance authority (the card's mode)", () => {
  /** A card delivered to `in_review` by its worker — one move from acceptance. */
  const delivered = (commands, acceptanceMode) => {
    const task = commands.createTask({
      projectId: "proj",
      title: `Work (${acceptanceMode})`,
      assignee: "linus",
      assigneeKind: "agent",
      acceptanceMode,
      actor: AGENT,
    });
    commands.claim({ id: task.id, actor: AGENT });
    commands.deliver({ taskId: task.id, report: report(), actor: AGENT });
    return task;
  };

  it("refuses an agent closing a human card, and names the human", async () => {
    await board(async ({ commands }) => {
      const task = delivered(commands, "human");
      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "done", actor: AGENT }),
        (err) => {
          assert.equal(err.code, "ACCEPTANCE_FORBIDDEN");
          assert.equal(err.http, 409);
          assert.deepEqual(err.details.allowed, ["human"]);
          assert.equal(err.details.mode, "human");
          assert.equal(err.details.actorKind, "agent");
          return true;
        },
      );
      assert.equal(commands.getTask({ id: task.id }).status, "in_review", "the refusal moves nothing");
    });
  });

  it("lets a human close a human card, and the board close an off card", async () => {
    await board(async ({ commands }) => {
      const byHuman = delivered(commands, "human");
      approveReview(commands, byHuman);
      assert.equal(commands.moveStatus({ id: byHuman.id, to: "done", actor: HUMAN }).status, "done");

      const bySystem = delivered(commands, "off");
      assert.equal(
        commands.moveStatus({ id: bySystem.id, to: "done", actor: { kind: "system", id: "Board" } }).status,
        "done",
      );
    });
  });

  it("applies the same rule to `deliver --to done`", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Waived, then accepted",
        assignee: "linus",
        assigneeKind: "agent",
        acceptanceMode: "human",
        actor: AGENT,
      });
      commands.claim({ id: task.id, actor: AGENT });
      commands.moveStatus({
        id: task.id,
        to: "in_review",
        noReport: true,
        reason: "audited waiver, no commit",
        actor: AGENT,
      });

      assert.throws(
        () => commands.deliver({ taskId: task.id, to: "done", report: report(), actor: AGENT }),
        (err) => err.code === "ACCEPTANCE_FORBIDDEN",
      );
      assert.equal(commands.getTask({ id: task.id }).status, "in_review");
      approveReview(commands, commands.getTask({ id: task.id }));
      assert.equal(
        commands.deliver({ taskId: task.id, to: "done", report: report(), actor: HUMAN }).task.status,
        "done",
      );
    });
  });

});

describe("commands/tasks — listCandidates (poll read)", () => {
  /** A todo card assigned to linus, the poll's assignee. */
  const linusTodo = (commands, extra = {}) =>
    commands.createTask({ projectId: "proj", title: "For linus", assignee: "linus", assigneeKind: "agent", actor: AGENT, ...extra });

  it("returns ready candidates with the card's projection, and is read-only", async () => {
    await board(async ({ db, commands }) => {
      const candidate = linusTodo(commands, { title: "Candidate" });
      // Same assignee but already claimed → not a ready candidate.
      const claimed = linusTodo(commands, { title: "Claimed", allowDup: true });
      commands.claim({ id: claimed.id, actor: AGENT });
      // A different assignee's ready card must not leak across.
      commands.createTask({ projectId: "proj", title: "For Terry", assignee: "terry", assigneeKind: "agent", actor: AGENT });

      const before = revision(db);
      const candidates = commands.listCandidates({ assignee: "linus" });

      assert.deepEqual(candidates.map((c) => c.identifier), [candidate.identifier]);
      assert.deepEqual(
        Object.keys(candidates[0]).sort(),
        [
          "assignee",
          "assignee_id",
          "assignee_kind",
          "created_at",
          "delivery_round",
          "id",
          "identifier",
          "meta",
          "priority",
          "project",
          "reason",
          "review_of",
          "review_round",
          "sort",
          "status",
          "target",
          "title",
          "version",
        ],
        "the poll read: the card's fields, its opaque meta, and `reason`",
      );
      // The loop routes by the card's assignee, not by whoever scanned it
      // (ADR 0015), so the read must carry the route as a board fact.
      assert.equal(candidates[0].assignee, "linus", "the dictionary display name");
      assert.equal(
        candidates[0].assignee_id,
        commands.getTask({ id: candidate.id }).assigneeId,
        "the stable dictionary id",
      );
      assert.equal(candidates[0].assignee_kind, "agent");
      assert.equal(candidates[0].target, null, "no meta.target on this card");
      assert.deepEqual(candidates[0].meta, {}, "the card's meta is projected whole");
      assert.equal(typeof candidates[0].created_at, "string", "the poll can read age without a get");
      assert.equal(candidates[0].review_of, null, "a normal card carries no review target");
      assert.equal(candidates[0].review_round, null);
      assert.equal(candidates[0].status, "todo", "the canonical status, never the ready alias");
      assert.equal(candidates[0].priority, "medium");
      assert.equal(candidates[0].project, "proj");
      assert.equal(candidates[0].sort, 0);
      assert.equal(candidates[0].reason, "ready");
      assert.equal(revision(db), before, "the poll read writes nothing");
    });
  });

  it("projects a review card's target and audited round", async () => {
    await board(async ({ commands }) => {
      const original = linusTodo(commands, { title: "Audit me", allowDup: true });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
      const review = linusTodo(commands, {
        title: "Review it",
        allowDup: true,
        meta: { review_of: original.identifier, review_round: "1", flow: "B" },
      });

      const candidates = commands.listCandidates({ assignee: "linus" });
      const projected = candidates.find((c) => c.identifier === review.identifier);
      assert.ok(projected, "the review card is a normal todo candidate for its reviewer");
      assert.equal(projected.review_of, original.identifier);
      assert.equal(projected.review_round, 1, "a string meta value is coerced to an integer");
      assert.equal(projected.status, "todo", "the review card runs through the normal claim→wake path");

      // A malformed round is refused at creation (0025): a marker describes a
      // real audit, so an unreadable round may not be stored as "any round".
      assert.throws(
        () =>
          linusTodo(commands, {
            title: "Review it badly",
            allowDup: true,
            meta: { review_of: original.identifier, review_round: "round-two" },
          }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "review_round",
      );
      // The structural marker is the id, not the identifier the meta carries.
      assert.equal(review.reviewOfId, original.id);
      assert.equal(review.reviewRound, 1);
    });
  });

  it("projects a review card created through the top-level review_of field", async () => {
    await board(async ({ commands }) => {
      const original = linusTodo(commands, { title: "Audit me", allowDup: true });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
      const review = linusTodo(commands, {
        title: "Review it",
        allowDup: true,
        reviewOf: original.identifier,
        reviewRound: 1,
      });

      const projected = commands
        .listCandidates({ assignee: "linus" })
        .find((candidate) => candidate.identifier === review.identifier);
      assert.ok(projected, "the review card is a normal todo candidate for its reviewer");
      assert.equal(projected.review_of, original.identifier);
      assert.equal(projected.review_round, 1);
    });
  });

  it("never offers an awaiting card, even as a stale claim (0034)", async () => {
    await board(async ({ db, commands }) => {
      const task = linusTodo(commands, { title: "Waiting", allowDup: true });
      commands.claim({ id: task.id, actor: AGENT });
      commands.moveStatus({
        id: task.id,
        to: "awaiting",
        awaitingReason: "E2",
        question: "which schema?",
        actor: AGENT,
      });
      // Age the dormant claim far past every window; `awaiting` is still excluded
      // because the poll only ever offers `in_progress` recoveries.
      db.prepare("UPDATE tasks SET heartbeat_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", task.id);
      assert.equal(
        commands.listCandidates({ assignee: "linus", stale: true }).some((candidate) => candidate.id === task.id),
        false,
      );

      // The human's decision re-queues it; then it is a normal todo candidate.
      commands.addComment({ taskId: task.id, body: "v2", kind: "confirm", actor: HUMAN });
      assert.deepEqual(
        commands.listCandidates({ assignee: "linus" }).map((candidate) => candidate.id),
        [task.id],
      );
    });
  });

  it("excludes a task whose depends_on is not done, and admits it once done", async () => {
    await board(async ({ db, commands }) => {
      const blocker = linusTodo(commands, { title: "Blocker", allowDup: true, acceptanceMode: "off" });
      const candidate = linusTodo(commands, { title: "Blocked", allowDup: true });
      commands.addRelation({ type: "blocks", source: blocker.id, target: candidate.id, actor: AGENT });

      // The blocker is still todo → the candidate's depends_on is unmet, and the
      // blocker itself (deps-free) is the only ready card.
      let candidates = commands.listCandidates({ assignee: "linus" });
      assert.deepEqual(candidates.map((c) => c.identifier), [blocker.identifier]);

      // Finish the blocker: claim, deliver with a report, review, done.
      commands.claim({ id: blocker.id, actor: AGENT });
      commands.deliver({ taskId: blocker.id, report: report(), actor: AGENT });
      commands.moveStatus({ id: blocker.id, to: "done", actor: HUMAN });

      candidates = commands.listCandidates({ assignee: "linus" });
      assert.deepEqual(
        candidates.map((c) => c.identifier),
        [candidate.identifier],
        "the blocked card becomes claimable exactly when every depends_on is done",
      );
    });
  });

  it("excludes epics and every non-todo status", async () => {
    await board(async ({ db, commands }) => {
      linusTodo(commands, { title: "An epic", kind: "epic" });
      const blocked = linusTodo(commands, { title: "Blocked card" });
      commands.moveStatus({ id: blocked.id, to: "blocked", actor: AGENT });

      assert.deepEqual(commands.listCandidates({ assignee: "linus" }), [], "epic and blocked are never claimable");
    });
  });

  it("retires the deploy kind: create and update refuse it (0038)", async () => {
    await board(async ({ commands }) => {
      assert.throws(
        () => commands.createTask({ projectId: "proj", title: "Rebuild dist", kind: "deploy", actor: AGENT }),
        (err) => err.code === "VALIDATION_FAILED",
      );
      const task = linusTodo(commands, { title: "Ordinary card" });
      assert.throws(
        () => commands.updateTask({ id: task.id, patch: { kind: "deploy" }, actor: AGENT }),
        (err) => err.code === "VALIDATION_FAILED",
      );
    });
  });

  it("resolves the assignee by display name or normalised name", async () => {
    await board(async ({ db, commands }) => {
      const byName = commands.createTask({ projectId: "proj", title: "One", assignee: "Linus", assigneeKind: "agent", actor: AGENT });
      // A second spelling normalises to the same dictionary entry (F7: whitespace
      // and case are removed), so `linus` must find both.
      const byNorm = commands.createTask({ projectId: "proj", title: "Two", assignee: " l i n u s ", assigneeKind: "agent", actor: AGENT });

      const candidates = commands.listCandidates({ assignee: "linus" });
      assert.deepEqual(
        candidates.map((c) => c.id).sort(),
        [byName.id, byNorm.id].sort(),
        "id, display_name and normalized_name all resolve to the same entry",
      );
    });
  });

  it("with stale: true, adds in_progress tasks whose heartbeat expired (poll parity)", async () => {
    const NOW = "2026-10-08T00:00:00.000Z";
    const ago = (ms) => new Date(new Date(NOW).getTime() + ms).toISOString();
    const clock = () => NOW;

    await board(async ({ db, commands }) => {
      const staleSame = linusTodo(commands, { title: "Stale, same holder", allowDup: true });
      commands.claim({ id: staleSame.id, actor: AGENT });
      db.prepare("UPDATE tasks SET heartbeat_at = ? WHERE id = ?").run(ago(-31 * 60 * 1000), staleSame.id);

      // Stale for anyone (>6h) and held by someone else — the recovery pool's
      // other arm. The card is still *assigned* to linus, but a stale takeover
      // (only possible for an unassigned card via `claim`, so simulated here by
      // rewriting the holder) left it with a different executor.
      const staleAny = linusTodo(commands, { title: "Stale, any holder", allowDup: true });
      commands.claim({ id: staleAny.id, actor: AGENT });
      ensureActor(db, "Terry");
      db.prepare("UPDATE tasks SET claimed_by = 'Terry', heartbeat_at = ? WHERE id = ?").run(
        ago(-7 * 60 * 60 * 1000),
        staleAny.id,
      );

      // A fresh heartbeat is not a candidate, even with stale: true.
      const fresh = linusTodo(commands, { title: "Fresh", allowDup: true });
      commands.claim({ id: fresh.id, actor: AGENT });

      assert.deepEqual(commands.listCandidates({ assignee: "linus" }), [], "no todo cards remain, and stale is off");

      const withStale = commands.listCandidates({ assignee: "linus", stale: true });
      assert.deepEqual(
        withStale.map((c) => [c.identifier, c.reason]),
        [
          [staleSame.identifier, "stale_same"],
          [staleAny.identifier, "stale_any"],
        ],
      );
      assert.ok(withStale.every((c) => c.status === "in_progress"), "recovery candidates report in_progress");

      // The recovery pool is not scoped to the asker's own cards: past six hours
      // any agent may take the claim over, so a third agent must be able to
      // discover it. The 30-minute window stays holder-only.
      ensureActor(db, "jobs");
      const thirdParty = commands.listCandidates({ assignee: "jobs", stale: true });
      assert.deepEqual(
        thirdParty.map((c) => [c.identifier, c.reason]),
        [[staleAny.identifier, "stale_any"]],
        "another agent sees only the six-hour takeover, never the holder's 30-minute window",
      );

      // …and a name that resolves to no dictionary entry still gets the takeover
      // pool: the six-hour rule does not depend on who is asking.
      assert.deepEqual(
        commands.listCandidates({ assignee: "ghost", stale: true }).map((c) => [c.identifier, c.reason]),
        [[staleAny.identifier, "stale_any"]],
      );
    }, { clock });
  });

  it("includeUnassigned adds the unassigned public pool, after assigned cards", async () => {
    await board(async ({ commands }) => {
      const assigned = linusTodo(commands, { title: "Assigned" });
      // The public pool: a claimable card nobody is routed to yet.
      const pool = commands.createTask({ projectId: "proj", title: "Public pool", actor: AGENT });
      commands.createTask({ projectId: "proj", title: "Pool epic", kind: "epic", actor: AGENT });
      const blockedPool = commands.createTask({ projectId: "proj", title: "Blocked pool", actor: AGENT });
      const poolBlocker = commands.createTask({ projectId: "proj", title: "Pool blocker", actor: AGENT });
      commands.addRelation({ type: "blocks", source: poolBlocker.id, target: blockedPool.id, actor: AGENT });
      commands.createTask({ projectId: "proj", title: "Someone else", assignee: "terry", assigneeKind: "agent", actor: AGENT });

      // Without the flag the read is unchanged: exactly the assigned ready card.
      assert.deepEqual(
        commands.listCandidates({ assignee: "linus" }).map((c) => c.identifier),
        [assigned.identifier],
      );

      const pooled = commands.listCandidates({ assignee: "linus", includeUnassigned: true });
      // The bucket stays the first key; the weight order now refines *within*
      // it, so the two pool cards may swap against creation order (the blocker
      // unblocks one card, so it leads the pool).
      assert.deepEqual(
        pooled.map((c) => c.reason),
        ["ready", "unassigned", "unassigned"],
        "assigned first, then the pool; epic, blocked and another assignee's cards stay out",
      );
      assert.deepEqual(
        pooled.map((c) => c.identifier).sort(),
        [assigned.identifier, pool.identifier, poolBlocker.identifier].sort(),
      );
      assert.equal(pooled[1].reason, "unassigned");
      assert.equal(pooled[1].status, "todo");

      // The pool is offered even to a name with no dictionary entry — the read
      // must not early-return just because the assignee resolves to nothing.
      assert.deepEqual(
        commands.listCandidates({ assignee: "ghost", includeUnassigned: true }).map((c) => c.identifier).sort(),
        [pool.identifier, poolBlocker.identifier].sort(),
      );
    });
  });
});

describe("commands/tasks — claim requires the actor to be the assignee (T-20261009-230500)", () => {
  const assignedTo = (commands, name, extra = {}) =>
    commands.createTask({
      projectId: "proj",
      title: `For ${name}`,
      assignee: name,
      assigneeKind: "agent",
      actor: AGENT,
      ...extra,
    });

  it("lets the assignee claim their own card (normalised: actor linus == assignee Linus)", async () => {
    await board(async ({ db, commands }) => {
      const task = assignedTo(commands, "Linus");
      const claimed = commands.claim({ id: task.id, actor: AGENT });
      assert.equal(claimed.stole, false);
      assert.equal(claimed.task.status, "in_progress");
      // The actor row `createTask` made for the assignee `Linus` — `norm` folds the
      // case, so the claimant `linus` is that same person, and the stored spelling wins.
      assert.equal(actorName(db, claimed.task.claimedBy), "Linus");
    });
  });

  it("enforces concrete assigneeKind platform lock and allows multi-platform claim for assigneeKind=agent (ADR 0052)", async () => {
    await board(async ({ db, commands }) => {
      const claudeActor = { kind: "claude", id: "Linus" };
      const codexActor = { kind: "codex", id: "Linus" };

      // Concrete platform lock: pinned to claude
      const pinned = assignedTo(commands, "Linus", { assigneeKind: "claude", title: "Pinned to claude", allowDup: true });
      const before = revision(db);
      assert.throws(() => commands.claim({ id: pinned.id, actor: codexActor }), (err) => {
        assert.equal(err.code, "not_assignee");
        assert.equal(err.http, 409);
        return true;
      });
      assert.equal(revision(db), before, "cross-platform refusal writes nothing");

      const matched = commands.claim({ id: pinned.id, actor: claudeActor });
      assert.equal(matched.stole, false);
      assert.equal(matched.task.claimedKind, "claude");

      // Concrete platform lock can still be overridden explicitly with --allow-steal --reason
      const pinnedForSteal = assignedTo(commands, "Linus", { assigneeKind: "claude", title: "Pinned steal", allowDup: true });
      const stolen = commands.claim({
        id: pinnedForSteal.id,
        actor: codexActor,
        allowSteal: true,
        reason: "claude unavailable; explicit codex fallback takeover",
      });
      assert.equal(stolen.stole, true);
      assert.equal(stolen.task.claimedKind, "codex");

      // Generic 'agent' routing allows any concrete platform with the same role
      const genericA = assignedTo(commands, "Linus", { assigneeKind: "agent", title: "Generic codex", allowDup: true });
      const claimedByCodex = commands.claim({ id: genericA.id, actor: codexActor });
      assert.equal(claimedByCodex.stole, false);
      assert.equal(claimedByCodex.task.claimedKind, "codex");

      const genericB = assignedTo(commands, "Linus", { assigneeKind: "agent", title: "Generic claude", allowDup: true });
      const claimedByClaude = commands.claim({ id: genericB.id, actor: claudeActor });
      assert.equal(claimedByClaude.stole, false);
      assert.equal(claimedByClaude.task.claimedKind, "claude");
    });
  });

  it("blocks cross-platform reuse and <6h reclaim by the same role while in_progress (ADR 0052)", async () => {
    let now = "2026-10-08T10:00:00.000Z";
    await board(
      async ({ db, commands }) => {
        const claudeActor = { kind: "claude", id: "Linus" };
        const codexActor = { kind: "codex", id: "Linus" };

        const generic = assignedTo(commands, "Linus", { assigneeKind: "agent", title: "In-flight generic", allowDup: true });
        const pinned = assignedTo(commands, "Linus", { assigneeKind: "claude", title: "In-flight pinned", allowDup: true });
        commands.claim({ id: generic.id, actor: claudeActor });
        commands.claim({ id: pinned.id, actor: claudeActor });

        // 5 minutes later (fresh window): codex/Linus must conflict on both generic and pinned cards.
        now = "2026-10-08T10:05:00.000Z";
        const revFresh = revision(db);
        for (const card of [generic, pinned]) {
          assert.throws(
            () => commands.claim({ id: card.id, actor: codexActor }),
            (err) => err.code === "EXECUTION_ACTIVE" && err.http === 409,
          );
        }
        assert.equal(revision(db), revFresh, "cross-platform fresh refusal writes nothing");
        // Same platform reuses cleanly.
        assert.equal(commands.claim({ id: generic.id, actor: claudeActor }).reused, true);

        // 70 minutes later (mid-stale <6h window): codex/Linus must still conflict and cannot hijack claimedKind.
        now = "2026-10-08T11:10:00.000Z";
        const revMid = revision(db);
        for (const card of [generic, pinned]) {
          assert.throws(
            () => commands.claim({ id: card.id, actor: codexActor }),
            (err) => err.code === "EXECUTION_ACTIVE" && err.http === 409,
          );
          assert.equal(commands.getTask({ id: card.id }).claimedKind, "claude");
        }
        assert.equal(revision(db), revMid, "cross-platform mid-stale refusal writes nothing");
        // Same platform re-claims cleanly without steal.
        const reclaimed = commands.claim({ id: pinned.id, actor: claudeActor });
        assert.equal(reclaimed.stole, false);
        assert.equal(reclaimed.task.claimedKind, "claude");
      },
      { clock: () => now },
    );
  });

  it("refuses a different actor with not_assignee (409) and writes nothing", async () => {
    await board(async ({ db, commands }) => {
      const task = assignedTo(commands, "Linus");
      const before = revision(db);
      assert.throws(() => commands.claim({ id: task.id, actor: HUMAN }), (err) => {
        assert.equal(err.code, "not_assignee");
        assert.equal(err.http, 409);
        assert.match(err.hint.fix, /--allow-steal/);
        return true;
      });
      assert.equal(revision(db), before, "a refused claim changes nothing");
      assert.equal(commands.getTask({ id: task.id }).status, "todo");
    });
  });

  it("takes somebody else's card with allowSteal, leaving a readable change comment", async () => {
    await board(async ({ db, commands }) => {
      const task = assignedTo(commands, "Linus");
      const claimed = commands.claim({
        id: task.id,
        actor: HUMAN,
        allowSteal: true,
        reason: "linus is unavailable, taking the card over",
      });
      assert.equal(claimed.stole, true);
      assert.equal(actorName(db, claimed.task.claimedBy), "Terry");

      const comments = commands.listComments({ taskId: task.id });
      assert.equal(comments.length, 1);
      assert.equal(comments[0].kind, "change");
      assert.match(comments[0].body, /Linus/, "names the original assignee");
      assert.match(comments[0].body, /Terry/, "names the new claimer");
      assert.match(comments[0].body, /unavailable/, "carries the reason");
    });
  });

  it("refuses allowSteal without a real reason, writing nothing", async () => {
    await board(async ({ db, commands }) => {
      const task = assignedTo(commands, "Linus");
      const before = revision(db);
      for (const reason of [undefined, "", "short"]) {
        assert.throws(
          () => commands.claim({ id: task.id, actor: HUMAN, allowSteal: true, reason }),
          (err) => {
            assert.equal(err.code, "VALIDATION_FAILED", JSON.stringify(reason));
            assert.equal(err.details.field, "reason");
            return true;
          },
        );
      }
      assert.equal(commands.getTask({ id: task.id }).status, "todo");
      assert.equal(revision(db), before, "a refused steal changes nothing");
    });
  });

  it("refuses an epic and a backlog card", async () => {
    await board(async ({ commands }) => {
      const epic = commands.createTask({
        projectId: "proj",
        title: "An epic",
        kind: "epic",
        assignee: "linus",
        assigneeKind: "agent",
        actor: AGENT,
      });
      assert.throws(
        () => commands.claim({ id: epic.id, actor: AGENT }),
        (err) => err.code === "not_claimable" && err.http === 409,
      );

      const backlog = commands.createTask({ projectId: "proj", title: "Later", status: "backlog", actor: AGENT });
      assert.throws(
        () => commands.claim({ id: backlog.id, actor: AGENT }),
        (err) => err.code === "INVALID_TRANSITION",
      );
    });
  });

  it("only the holder may re-claim between 10 minutes and 6 hours", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });

      const fresh = (ms) => new Date(Date.now() - ms).toISOString();
      db.prepare("UPDATE tasks SET heartbeat_at = ? WHERE id = ?").run(fresh(70 * 60 * 1000), task.id);

      const again = commands.claim({ id: task.id, actor: AGENT });
      assert.equal(again.reused, false, "a stale-for-holder claim is re-taken, not reused");
      assert.equal(again.stole, false, "the holder keeps the lock, so it is not an audited steal");

      // Rewind again and let somebody else try — inside the window they may not.
      db.prepare("UPDATE tasks SET heartbeat_at = ? WHERE id = ?").run(fresh(70 * 60 * 1000), task.id);
      assert.throws(() => commands.claim({ id: task.id, actor: HUMAN }), (err) => err.code === "EXECUTION_ACTIVE");
    });
  });

  /** A card claimed by linus (so the claim recorded the route), aged past 6h. */
  const rottenClaim = (db, commands) => {
    const task = commands.createTask({ projectId: "proj", title: "Ship", actor: AGENT });
    commands.claim({ id: task.id, actor: AGENT });
    db.prepare("UPDATE tasks SET heartbeat_at = ? WHERE id = ?").run(
      new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString(),
      task.id,
    );
    return task;
  };

  it("refuses a non-assignee stale takeover without --allow-steal", async () => {
    await board(async ({ db, commands }) => {
      const task = rottenClaim(db, commands);
      assert.throws(
        () => commands.claim({ id: task.id, actor: HUMAN }),
        (err) => {
          assert.equal(err.code, "not_assignee");
          assert.match(err.hint.fix, /taskctl issue claim .*--allow-steal --reason/);
          return true;
        },
      );
      // Nothing was written: the lock is still linus's.
      const current = commands.getTask({ id: task.id });
      assert.equal(actorName(db, current.claimedBy), "linus");
      assert.equal(commands.listComments({ taskId: task.id }).length, 0);
    });
  });

  it("lets the assignee take its own rotten claim back, and it is audited", async () => {
    await board(async ({ db, commands }) => {
      const task = rottenClaim(db, commands);
      const again = commands.claim({ id: task.id, actor: AGENT });
      assert.equal(again.reused, false, "the stale lock is re-taken, not reused");
      assert.equal(again.stole, true);
      assert.equal(actorName(db, again.task.claimedBy), "linus");

      const comments = commands.listComments({ taskId: task.id });
      assert.equal(comments.length, 1, "the >6h re-claim leaves a change comment");
      assert.equal(comments[0].kind, "change");
      assert.match(comments[0].body, /linus/, "names the previous holder");
      assert.doesNotMatch(comments[0].body, /--allow-steal/, "the assignee needed no override");
    });
  });

  it("lets a non-assignee take over with --allow-steal, and the override is readable", async () => {
    await board(async ({ db, commands }) => {
      const task = rottenClaim(db, commands);
      const stolen = commands.claim({
        id: task.id,
        actor: HUMAN,
        allowSteal: true,
        reason: "linus is on another card",
      });
      assert.equal(stolen.stole, true);
      assert.equal(actorName(db, stolen.task.claimedBy), "Terry");
      assert.equal(
        actorName(db, commands.getTask({ id: task.id }).assigneeId),
        "linus",
        "an audited takeover changes the executor, not the route",
      );

      const comments = commands.listComments({ taskId: task.id });
      assert.equal(comments.length, 1);
      assert.equal(comments[0].kind, "change");
      assert.match(comments[0].body, /linus/, "names the assignee whose route was overridden");
      assert.match(comments[0].body, /--allow-steal/);
      assert.match(comments[0].body, /linus is on another card/, "and carries the reason");
    });
  });

  it("refuses a >6h override without a real reason", async () => {
    await board(async ({ db, commands }) => {
      const task = rottenClaim(db, commands);
      assert.throws(
        () => commands.claim({ id: task.id, actor: HUMAN, allowSteal: true, reason: "short" }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "reason",
      );
      assert.equal(actorName(db, commands.getTask({ id: task.id }).claimedBy), "linus");
    });
  });

  it("re-routes an in_progress card without moving its claim", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Reroute", actor: AGENT });
      const claimed = commands.claim({ id: task.id, actor: AGENT });
      const holder = claimed.task.claimedBy;

      const reassigned = commands.updateTask({
        id: task.id,
        assignee: "Jobs",
        forceCreate: true,
        actor: AGENT,
      });
      assert.notEqual(reassigned.assigneeId, claimed.task.assigneeId, "the route changed");
      assert.equal(reassigned.claimedBy, holder, "the execution lock is not a routing edit");
      assert.equal(reassigned.status, "in_progress");
    });
  });
});

describe("commands/tasks — move to in_progress is the claim path", () => {
  it("stamps the claim and logs task_claimed for a todo card", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship", actor: AGENT });
      const moved = commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      assert.equal(moved.status, "in_progress");
      assert.equal(actorName(db, moved.claimedBy), "linus");
      assert.match(moved.claimedAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.match(moved.heartbeatAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.deepEqual(activitiesFor(db, task.id), ["task_created", "task_claimed"]);
    });
  });

  it("refuses moving somebody else's card to in_progress (not_assignee)", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "For Linus",
        assignee: "Linus",
        assigneeKind: "agent",
        actor: AGENT,
      });
      assert.throws(() => commands.moveStatus({ id: task.id, to: "in_progress", actor: HUMAN }), (err) => {
        assert.equal(err.code, "not_assignee");
        assert.equal(err.http, 409);
        return true;
      });
    });
  });

  it("honours allowSteal on the move and leaves a change comment", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "For Linus",
        assignee: "Linus",
        assigneeKind: "agent",
        actor: AGENT,
      });
      const moved = commands.moveStatus({
        id: task.id,
        to: "in_progress",
        actor: HUMAN,
        allowSteal: true,
        reason: "linus is on another card, taking this over",
      });
      assert.equal(actorName(db, moved.claimedBy), "Terry");
      assert.equal(commands.listComments({ taskId: task.id }).length, 1);
    });
  });

  it("leaves a rework untouched: in_review -> in_progress never re-checks the assignee", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "For Linus",
        assignee: "Linus",
        assigneeKind: "agent",
        actor: AGENT,
      });
      commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      commands.deliver({ taskId: task.id, report: report(), actor: AGENT });

      // A different actor sends it back for rework — the non-claim path keeps
      // the existing execution lock and does not re-check the assignee.
      const rework = commands.moveStatus({ id: task.id, to: "in_progress", actor: HUMAN });
      assert.equal(rework.status, "in_progress");
      // The lock is the actor row the assignee `Linus` named, so the display
      // spelling is `Linus` — `norm` folded the claimant's case onto that row.
      assert.equal(actorName(db, rework.claimedBy), "Linus", "a rework never drops the executor's lock");
      assert.deepEqual(activitiesFor(db, task.id), [
        "task_created",
        "task_claimed",
        "task_delivered",
        "task_moved",
      ]);
    });
  });
});

/**
 * T-20261014-152924 ① — the execution claim never outlives the card's work cycle.
 *
 * Terry's report, as a sequence: a card that is claimed (`in_progress`) is
 * dragged back to `todo` and then to `backlog`. Both legs are legal transitions;
 * the claim was the thing that was not released, so the second leg tripped the
 * schema's own `CHECK (claimed_by IS NULL OR status <> 'backlog')` and the board
 * showed the raw SQLite sentence. The fix belongs to the *first* leg — the move
 * that takes a card out of the work cycle drops the claim in the same write —
 * which is what these cases pin down, together with the two paths that must
 * **keep** the lock so the same executor can resume.
 */
describe("commands/tasks — the execution claim follows the work cycle (T-20261014-152924)", () => {
  async function claimed(commands, actor = AGENT) {
    const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor });
    // `claim` returns the *updated* DTO; the one `createTask` handed back is the
    // pre-claim revision and reads `claimedBy === null`.
    return commands.claim({ id: task.id, actor }).task;
  }

  it("walks Terry's drag — in_progress → todo → backlog — and never reaches the CHECK", async () => {
    await board(async ({ db, commands }) => {
      const task = await claimed(commands);
      assert.equal(actorName(db, task.claimedBy), "linus");

      const todo = commands.moveStatus({ id: task.id, to: "todo", actor: AGENT });
      assert.equal(todo.claimedBy, null, "leaving the work cycle releases the lock");
      assert.equal(todo.claimedAt, null, "and its two timestamps with it");
      assert.equal(todo.heartbeatAt, null);

      // The leg that used to fail with `CHECK constraint failed: …`.
      const backlog = commands.moveStatus({ id: task.id, to: "backlog", actor: HUMAN });
      assert.equal(backlog.status, "backlog");
      assert.equal(backlog.claimedBy, null);
      assert.equal(
        db.prepare("SELECT claimed_by FROM tasks WHERE id = ?").get(task.id).claimed_by,
        null,
        "the row itself carries no claim, not merely the DTO",
      );
      assert.deepEqual(activitiesFor(db, task.id), [
        "task_created",
        "task_claimed",
        "task_moved",
        "task_moved",
      ]);
    });
  });

  // TP-0125 — the direct edge exists so the exit does not re-enter the work
  // cycle on its way to the queue.
  it("walks in_progress → backlog directly, releasing the lock in the same write", async () => {
    await board(async ({ db, commands }) => {
      const task = await claimed(commands);
      const backlog = commands.moveStatus({ id: task.id, to: "backlog", actor: HUMAN });
      assert.equal(backlog.status, "backlog");
      assert.equal(backlog.claimedBy, null);
      assert.equal(backlog.claimedAt, null);
      assert.equal(backlog.heartbeatAt, null);
      assert.equal(
        db.prepare("SELECT claimed_by FROM tasks WHERE id = ?").get(task.id).claimed_by,
        null,
      );
    });
  });

  it("cancels a delivered card in one move, without bumping its round (TP-0125)", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      const delivered = commands.deliver({ taskId: task.id, report: report(), actor: AGENT });
      assert.equal(delivered.task.status, "in_review");
      assert.equal(actorName(db, delivered.task.claimedBy), "linus", "review keeps the same executor's claim");

      const canceled = commands.moveStatus({ id: task.id, to: "canceled", actor: HUMAN });
      assert.equal(canceled.status, "canceled");
      assert.equal(canceled.claimedBy, null, "a finished card is nobody's");
      assert.equal(canceled.deliveryRound, 1, "in_review → canceled is terminal, not a rework");
    });
  });

  it("releases the lock for the terminal pair too, so a finished card is nobody's", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ship M1", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      const canceled = commands.moveStatus({ id: task.id, to: "canceled", actor: HUMAN });
      assert.equal(canceled.claimedBy, null);
      assert.equal(db.prepare("SELECT claimed_by FROM tasks WHERE id = ?").get(task.id).claimed_by, null);
    });
  });

  it("keeps the lock on in_progress ↔ awaiting — the same attempt, paused", async () => {
    await board(async ({ db, commands }) => {
      const task = await claimed(commands);
      const waiting = commands.moveStatus({
        id: task.id,
        to: "awaiting",
        awaitingReason: "E1",
        question: "is this the intended scope?",
        actor: AGENT,
      });
      assert.equal(actorName(db, waiting.claimedBy), "linus", "asking a human does not hand the card over");
      const resumed = commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      assert.equal(actorName(db, resumed.claimedBy), "linus");
      assert.equal(resumed.heartbeatAt, task.heartbeatAt, "resuming does not re-stamp the attempt");
    });
  });

  it("an agent must ask a question to enter awaiting; a human may park silently (0034)", async () => {
    await board(async ({ db, commands }) => {
      const task = await claimed(commands);
      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "awaiting", awaitingReason: "E2", actor: AGENT }),
        (err) => err.code === "QUESTION_REQUIRED" && err.http === 422,
      );
      assert.equal(commands.getTask({ id: task.id }).status, "in_progress", "a refusal writes nothing");

      const waiting = commands.moveStatus({
        id: task.id,
        to: "awaiting",
        awaitingReason: "E2",
        question: "which schema?",
        actor: AGENT,
      });
      assert.equal(waiting.status, "awaiting");
      const [question] = commands
        .listComments({ taskId: task.id })
        .filter((comment) => comment.kind === "question");
      assert.equal(question.body, "which schema?");
      const moved = db
        .prepare(
          "SELECT changes_json FROM task_activities WHERE task_id = ? AND event = 'task_moved' ORDER BY id DESC LIMIT 1",
        )
        .get(task.id);
      assert.equal(JSON.parse(moved.changes_json).questionCommentId, question.id);

      // Back into the work and out again: the still-unanswered question is
      // reused, so the worker does not have to repeat it.
      commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      assert.equal(
        commands.moveStatus({ id: task.id, to: "awaiting", awaitingReason: "E2", actor: AGENT }).status,
        "awaiting",
      );

      // A human parks a card without inventing a question.
      const parked = commands.createTask({
        projectId: "proj",
        title: "Parked",
        allowDup: true,
        actor: AGENT,
      });
      commands.claim({ id: parked.id, actor: AGENT });
      assert.equal(
        commands.moveStatus({ id: parked.id, to: "awaiting", awaitingReason: "E1", actor: HUMAN }).status,
        "awaiting",
      );
    });
  });

  it("keeps the lock across a block and a rework, so the executor can resume", async () => {
    await board(async ({ db, commands }) => {
      const task = await claimed(commands);
      const blocked = commands.moveStatus({ id: task.id, to: "blocked", actor: AGENT, blockedReason: "dependency" });
      assert.equal(actorName(db, blocked.claimedBy), "linus", "a stopped card is still the same executor's card");
      const unblocked = commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      assert.equal(actorName(db, unblocked.claimedBy), "linus");
    });
  });

  it("leaves a blocked card for the queue with no reason, releasing the claim (TP-0127)", async () => {
    await board(async ({ commands }) => {
      const task = await claimed(commands);
      const blocked = commands.moveStatus({ id: task.id, to: "blocked", actor: AGENT, blockedReason: "dependency" });

      // The pre-check is the whitelist: `backlog` is a legal exit, and the move
      // needs no `reason` (unlike a reopen) and no `blocked_reason`.
      const released = commands.moveStatus({ id: task.id, to: "backlog", actor: AGENT });
      assert.equal(released.status, "backlog");
      assert.equal(released.claimedBy, null, "backlog can hold no claim");
      assert.equal(released.blockedReason, null, "the class described the block, and the block ended");
      assert.equal(released.blockedAt, blocked.blockedAt, "the stop's timestamp is history and stays");
      assert.equal(released.deliveryRound, blocked.deliveryRound, "leaving blocked is not a new round");
      assert.equal(released.version, blocked.version + 1, "one CAS write");
    });
  });
});

describe("commands/tasks — the acceptance mode and the two terminality gates", () => {
  const SYSTEM = { kind: "system", id: "Board" };

  /** Put a card in `in_review` the legal way (claim, then deliver). */
  const deliverCard = (commands, task, actor = AGENT) => {
    commands.claim({ id: task.id, actor });
    return commands.deliver({ taskId: task.id, report: report(), actor });
  };

  /** Put a top-level epic in `in_review` (it cannot be claimed). */
  const deliverEpic = (commands, epic) =>
    commands.deliver({ taskId: epic.id, report: report(), actor: AGENT });

  /** Is the acceptance of this card refused, and with which code? */
  const refusal = (fn) => {
    try {
      fn();
      return null;
    } catch (err) {
      assert.ok(err instanceof DomainError, err?.stack ?? String(err));
      return err.code;
    }
  };

  /* --------------------------------------------------------------- mode */

  it("human mode: only a human closes; the board and an agent are refused", async () => {
    for (const actor of [SYSTEM, AGENT]) {
      await board(async ({ commands }) => {
        const task = commands.createTask({
          projectId: "proj",
          title: "Top",
          acceptanceMode: "human",
          actor: AGENT,
        });
        deliverCard(commands, task);
        assert.equal(
          refusal(() => commands.moveStatus({ id: task.id, to: "done", actor })),
          "ACCEPTANCE_FORBIDDEN",
        );
      });
    }
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Top",
        acceptanceMode: "human",
        actor: AGENT,
      });
      deliverCard(commands, task);
      approveReview(commands, commands.getTask({ id: task.id }));
      assert.equal(commands.moveStatus({ id: task.id, to: "done", actor: HUMAN }).status, "done");
    });
  });

  it("off mode: any non-blank writer closes, including the worker", async () => {
    for (const actor of [AGENT, { kind: "claude", id: "claude" }, SYSTEM, HUMAN]) {
      await board(async ({ commands }) => {
        const task = commands.createTask({
          projectId: "proj",
          title: "Top",
          acceptanceMode: "off",
          actor: AGENT,
        });
        deliverCard(commands, task);
        assert.equal(commands.moveStatus({ id: task.id, to: "done", actor }).status, "done");
      });
    }
  });

  it("off mode: in_progress → done directly, without a review or in_review", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Direct",
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.claim({ id: task.id, actor: AGENT });
      assert.equal(commands.moveStatus({ id: task.id, to: "done", actor: AGENT }).status, "done");
    });
  });

  it("agent mode: the evidence is the gate, not the kind", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Reviewed",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, task);
      // No review has run, so every writer is refused by the evidence gate —
      // including the board's own kind. Declaring a kind buys no authority.
      assert.equal(
        refusal(() => commands.moveStatus({ id: task.id, to: "done", actor: AGENT })),
        "REVIEW_REQUIRED",
      );
      assert.equal(
        refusal(() => commands.moveStatus({ id: task.id, to: "done", actor: SYSTEM })),
        "REVIEW_REQUIRED",
      );
      assert.equal(commands.getTask({ id: task.id }).status, "in_review");
    });
  });

  it("a review card is closed by the human or the board, never the reviewer", async () => {
    const makeReview = (commands) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        meta: { review_of: original.identifier, review_round: 1 },
        actor: AGENT,
      });
      deliverCard(commands, review);
      return review;
    };

    for (const actor of [HUMAN, SYSTEM]) {
      await board(async ({ commands }) => {
        const review = makeReview(commands);
        assert.equal(commands.moveStatus({ id: review.id, to: "done", actor }).status, "done");
      });
    }
    await board(async ({ commands }) => {
      const review = makeReview(commands);
      assert.equal(
        refusal(() => commands.moveStatus({ id: review.id, to: "done", actor: AGENT })),
        "ACCEPTANCE_FORBIDDEN",
      );
    });
  });

  it("the agent that wrote the verdict never closes the card it reviewed", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        meta: { review_of: original.identifier, review_round: 1 },
        actor: AGENT,
      });
      commands.claim({ id: review.id, actor: AGENT });
      commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE\nlooks good",
          evidence: [
            { kind: "commit", sha: "dcd7d15" },
            { kind: "command", cmd: "node --test test/io.test.mjs", exit_code: 0 },
          ],
        }),
        actor: AGENT,
      });
      // The evidence is complete, and the writer is still refused because it is
      // the verdict's author — the exclusion is checked before any gate it
      // would otherwise pass.
      assert.equal(
        refusal(() => commands.moveStatus({ id: original.id, to: "done", actor: AGENT })),
        "ACCEPTANCE_FORBIDDEN",
      );
      // Another actor applies the same APPROVE (the review card is still open,
      // which is the loop's protocol: original first, review card last).
      assert.equal(commands.moveStatus({ id: original.id, to: "done", actor: SYSTEM }).status, "done");
    });
  });

  /* --------------------------------------------------------- review-ready */

  it("a human closing a top-level card needs the current round's reviews resolved", async () => {
    for (const status of ["todo", "in_progress", "in_review", "blocked", "awaiting"]) {
      await board(async ({ commands }) => {
        const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
        deliverCard(commands, original);
        const review = commands.createTask({
          projectId: "proj",
          title: "Review",
          allowDup: true,
          meta: { review_of: original.identifier, review_round: 1 },
          actor: AGENT,
        });
        if (status !== "todo") {
          // `in_review`/`blocked` are reached through the work; the other
          // statuses directly from `todo`.
          if (status === "awaiting" || status === "in_review" || status === "in_progress") {
            commands.claim({ id: review.id, actor: AGENT });
            if (status === "awaiting") {
              commands.moveStatus({
                id: review.id,
                to: "awaiting",
                awaitingReason: "E1",
                question: "what is the review waiting on?",
                actor: AGENT,
              });
            } else if (status === "in_review") {
              commands.deliver({ taskId: review.id, report: report(), actor: AGENT });
            }
          } else {
            commands.moveStatus({ id: review.id, to: "blocked", actor: AGENT });
          }
        }
        assert.equal(commands.getTask({ id: review.id }).status, status);
        assert.equal(
          refusal(() => commands.moveStatus({ id: original.id, to: "done", actor: HUMAN })),
          "REVIEW_PENDING",
          `a ${status} review holds the original open`,
        );
      });
    }
  });

  it("a done review releases an agent card; a canceled or stale one does not", async () => {
    // An APPROVE on the current round is the agent card's evidence.
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        meta: { review_of: original.identifier, review_round: 1 },
        actor: AGENT,
      });
      commands.claim({ id: review.id, actor: AGENT });
      commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE\nlooks good",
          evidence: [
            { kind: "commit", sha: "dcd7d15" },
            { kind: "command", cmd: "node --test test/io.test.mjs", exit_code: 0 },
          ],
        }),
        actor: AGENT,
      });
      // The human protocol is review-first: close the review card, then accept.
      commands.moveStatus({ id: review.id, to: "done", actor: HUMAN });
      assert.equal(commands.moveStatus({ id: original.id, to: "done", actor: HUMAN }).status, "done");
    });

    // A canceled review is not evidence, so the agent card still waits.
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        meta: { review_of: original.identifier, review_round: 1 },
        actor: AGENT,
      });
      commands.moveStatus({ id: review.id, to: "canceled", actor: AGENT });
      assert.equal(
        refusal(() => commands.moveStatus({ id: original.id, to: "done", actor: HUMAN })),
        "REVIEW_REQUIRED",
      );
    });

    // A review for an old round is history: the human card still waits for a
    // current-round review.
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "human",
        actor: AGENT,
      });
      deliverCard(commands, original);
      commands.createTask({
        projectId: "proj",
        title: "Old review",
        allowDup: true,
        meta: { review_of: original.identifier, review_round: 1 },
        actor: AGENT,
      });
      commands.moveStatus({ id: original.id, to: "in_progress", actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
      assert.equal(
        refusal(() => commands.moveStatus({ id: original.id, to: "done", actor: HUMAN })),
        "REVIEW_REQUIRED",
      );
    });
  });

  it("a NULL-round review covers every round (the conservative reading)", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      commands.createTask({
        projectId: "proj",
        title: "Review without a round",
        allowDup: true,
        meta: { review_of: original.identifier },
        actor: AGENT,
      });
      assert.equal(refusal(() => commands.moveStatus({ id: original.id, to: "done", actor: HUMAN })), "REVIEW_PENDING");
    });
  });

  it("deliver(to: done) applies the same review-ready gate", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        meta: { review_of: original.identifier, review_round: 1 },
        actor: AGENT,
      });
      assert.equal(
        refusal(() => commands.deliver({ taskId: original.id, to: "done", report: report(), actor: HUMAN })),
        "REVIEW_PENDING",
      );
    });
  });

  it("the board closes an off card without a review (the loop's write order)", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "off",
        actor: AGENT,
      });
      deliverCard(commands, original);
      assert.equal(commands.moveStatus({ id: original.id, to: "done", actor: SYSTEM }).status, "done");
    });
  });

  /* ------------------------------------------------- children-terminal gate */

  it("refuses in_review and done while a child is non-terminal", async () => {
    await board(async ({ commands }) => {
      const epic = commands.createTask({ projectId: "proj", title: "Container", kind: "epic", actor: AGENT });
      const child = commands.createTask({ projectId: "proj", title: "Child", allowDup: true, actor: AGENT });
      commands.addRelation({ type: "parent", source: epic.id, target: child.id, actor: AGENT });

      assert.equal(refusal(() => deliverEpic(commands, epic)), "CHILDREN_OPEN");
      // `done` is only reachable from in_review; start the epic there directly
      // through the legal delivery once the child is finished below.
      assert.equal(commands.getTask({ id: epic.id }).status, "todo", "a refused delivery writes nothing");
    });
  });

  it("passes once every child is terminal, and re-opens when a child is added", async () => {
    await board(async ({ commands }) => {
      // Explicit off: this case exercises the children-terminal and rollup
      // gates, then closes the container by hand.
      const epic = commands.createTask({
        projectId: "proj",
        title: "Container",
        kind: "epic",
        acceptanceMode: "off",
        actor: AGENT,
      });
      const child = commands.createTask({
        projectId: "proj",
        title: "Child",
        acceptanceMode: "off",
        allowDup: true,
        actor: AGENT,
      });
      commands.addRelation({ type: "parent", source: epic.id, target: child.id, actor: AGENT });

      deliverCard(commands, child);
      commands.moveStatus({ id: child.id, to: "done", actor: AGENT });
      // The last child landing closes the container automatically; if it did
      // not, the manual delivery must pass.
      assert.equal(commands.getTask({ id: epic.id }).status, "in_review");

      const late = commands.createTask({
        projectId: "proj",
        title: "Late",
        acceptanceMode: "off",
        allowDup: true,
        actor: AGENT,
      });
      commands.addRelation({ type: "parent", source: epic.id, target: late.id, actor: AGENT });
      assert.equal(refusal(() => commands.moveStatus({ id: epic.id, to: "done", actor: HUMAN })), "CHILDREN_OPEN");

      commands.moveStatus({ id: late.id, to: "canceled", actor: AGENT });
      // 0033 — the round-1 rollup predates `late`, so it cannot accept the epic.
      // Rework bumps the round; the sweep then writes a fresh rollup.
      assert.equal(refusal(() => commands.moveStatus({ id: epic.id, to: "done", actor: HUMAN })), "ROLLUP_STALE");
      commands.moveStatus({ id: epic.id, to: "in_progress", actor: HUMAN });
      commands.reconcileContainers();
      assert.equal(commands.getTask({ id: epic.id }).status, "in_review", "a new round, a new rollup");
      assert.equal(commands.moveStatus({ id: epic.id, to: "done", actor: HUMAN }).status, "done");
    });
  });

  it("a leaf card is unaffected; an empty epic has nothing to roll up", async () => {
    await board(async ({ commands }) => {
      const leaf = commands.createTask({
        projectId: "proj",
        title: "Leaf",
        acceptanceMode: "off",
        actor: AGENT,
      });
      deliverCard(commands, leaf);
      assert.equal(commands.moveStatus({ id: leaf.id, to: "done", actor: HUMAN }).status, "done");

      const empty = commands.createTask({ projectId: "proj", title: "Empty", kind: "epic", allowDup: true, actor: AGENT });
      assert.equal(refusal(() => deliverEpic(commands, empty)), "ROLLUP_STALE", "no children, no rollup");
    });
  });

  /* --------------------------------------------------- creation + marker */

  it("a card cannot be created awaiting, and a review marker must resolve", async () => {
    await board(async ({ commands }) => {
      assert.equal(
        refusal(() => commands.createTask({ projectId: "proj", title: "Awaiting", status: "awaiting", actor: AGENT })),
        "VALIDATION_FAILED",
      );
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        meta: { review_of: original.identifier, review_round: "1" },
        actor: AGENT,
      });
      assert.equal(review.reviewOfId, original.id);
      assert.equal(review.reviewRound, 1);
      assert.equal(
        refusal(() =>
          commands.createTask({
            projectId: "proj",
            title: "Dangling",
            allowDup: true,
            reviewOf: "PROJ-9999",
            actor: AGENT,
          }),
        ),
        "VALIDATION_FAILED",
      );
    });
  });

  it("stamps the resolved marker into meta without mutating the caller's meta", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);

      const callerMeta = { flow: "B" };
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        reviewOf: original.identifier,
        reviewRound: 1,
        meta: callerMeta,
        actor: AGENT,
      });
      assert.equal(review.meta.review_of, original.identifier, "the identifier, not the id");
      assert.equal(review.meta.review_round, 1, "an integer, not the caller's spelling");
      assert.equal(review.meta.flow, "B", "other meta keys survive");
      assert.deepEqual(callerMeta, { flow: "B" }, "the caller's object is never mutated");
      assert.equal(review.reviewOfId, original.id, "the column still holds the internal id");
      assert.equal(review.reviewRound, 1);

      // The meta path is normalized rather than trusted: an id and a string
      // round become the identifier and an integer.
      const metaInput = { review_of: original.id, review_round: "1" };
      const viaMeta = commands.createTask({
        projectId: "proj",
        title: "Review via meta",
        allowDup: true,
        meta: metaInput,
        actor: AGENT,
      });
      assert.equal(viaMeta.meta.review_of, original.identifier);
      assert.equal(viaMeta.meta.review_round, 1);
      assert.deepEqual(metaInput, { review_of: original.id, review_round: "1" });

      // No round: omit the key rather than write null/"".
      const noRound = commands.createTask({
        projectId: "proj",
        title: "Roundless review",
        allowDup: true,
        reviewOf: original.identifier,
        actor: AGENT,
      });
      assert.equal(Object.hasOwn(noRound.meta, "review_round"), false);
      assert.equal(noRound.reviewRound, null);
    });
  });

  it("refuses a review_of that names another review card", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        reviewOf: original.identifier,
        reviewRound: 1,
        actor: AGENT,
      });

      assert.throws(
        () =>
          commands.createTask({
            projectId: "proj",
            title: "Review of a review",
            allowDup: true,
            reviewOf: review.identifier,
            reviewRound: 1,
            actor: AGENT,
          }),
        (err) =>
          err.code === "VALIDATION_FAILED" &&
          err.details.field === "review_of" &&
          /cannot itself be reviewed/.test(err.message),
      );
    });
  });

  it("refuses a legacy meta.review_of that names another review card", async () => {
    await board(async ({ db, commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      const plain = commands.createTask({ projectId: "proj", title: "Plain", allowDup: true, actor: AGENT });
      // The immutability trigger covers the structural columns only; a legacy
      // row can still carry the marker in meta. The guard must fail closed.
      db.prepare("UPDATE tasks SET meta_json = ? WHERE id = ?").run(
        JSON.stringify({ review_of: original.identifier }),
        plain.id,
      );

      assert.throws(
        () =>
          commands.createTask({
            projectId: "proj",
            title: "Review of a legacy review",
            allowDup: true,
            reviewOf: plain.identifier,
            reviewRound: 1,
            actor: AGENT,
          }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "review_of",
      );
    });
  });

  it("requires review_round to equal the original's current delivery round", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original); // round 1, in_review
      commands.moveStatus({ id: original.id, to: "in_progress", actor: AGENT }); // round bumps to 2
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT }); // round 2, in_review

      assert.throws(
        () =>
          commands.createTask({
            projectId: "proj",
            title: "Stale review",
            allowDup: true,
            reviewOf: original.identifier,
            reviewRound: 1,
            actor: AGENT,
          }),
        (err) =>
          err.code === "VALIDATION_FAILED" &&
          err.details.field === "review_round" &&
          err.details.expected === 2,
      );

      const current = commands.createTask({
        projectId: "proj",
        title: "Current review",
        allowDup: true,
        reviewOf: original.identifier,
        reviewRound: 2,
        actor: AGENT,
      });
      assert.equal(current.reviewRound, 2);

      // Omitted still means "covers every round" for legacy callers.
      const agnostic = commands.createTask({
        projectId: "proj",
        title: "Round-agnostic review",
        allowDup: true,
        reviewOf: original.identifier,
        actor: AGENT,
      });
      assert.equal(agnostic.reviewRound, null);
    });
  });

  it("refuses an epic review card (it could never be claimed)", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      assert.throws(
        () =>
          commands.createTask({
            projectId: "proj",
            title: "Epic review",
            kind: "epic",
            allowDup: true,
            reviewOf: original.identifier,
            reviewRound: 1,
            actor: AGENT,
          }),
        (err) => {
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.equal(err.details.field, "kind");
          assert.deepEqual(err.details.allowed, ["task", "review"]);
          return true;
        },
      );
    });
  });

  it("requires the original to be in_review", async () => {
    for (const setup of ["todo", "in_progress", "done", "canceled"]) {
      await board(async ({ commands }) => {
        // `off` so this test can move the original to `done` without a review.
        const original = commands.createTask({
          projectId: "proj",
          title: "Original",
          acceptanceMode: "off",
          actor: AGENT,
        });
        if (setup === "in_progress") commands.claim({ id: original.id, actor: AGENT });
        if (setup === "done") {
          deliverCard(commands, original);
          commands.moveStatus({ id: original.id, to: "done", actor: HUMAN });
        }
        if (setup === "canceled") commands.moveStatus({ id: original.id, to: "canceled", actor: AGENT });

        assert.throws(
          () =>
            commands.createTask({
              projectId: "proj",
              title: "Review",
              allowDup: true,
              reviewOf: original.identifier,
              reviewRound: original.deliveryRound,
              actor: AGENT,
            }),
          (err) =>
            err.code === "VALIDATION_FAILED" &&
            err.details.field === "review_of" &&
            err.details.status === setup &&
            err.details.expected === "in_review" &&
            err.details.deliveryRound === original.deliveryRound &&
            /deliver/.test(err.hint?.fix ?? ""),
          `${setup} must be refused`,
        );
      });
    }

    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        reviewOf: original.identifier,
        reviewRound: original.deliveryRound,
        actor: AGENT,
      });
      assert.equal(review.reviewOfId, original.id, "in_review is the control case");
    });
  });

  it("reports review-of-review before original-status", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        reviewOf: original.identifier,
        reviewRound: original.deliveryRound,
        actor: AGENT,
      });

      // The review card itself is `todo`, so a status-first guard would report
      // "not in_review"; the marker guard must win.
      assert.throws(
        () =>
          commands.createTask({
            projectId: "proj",
            title: "Review of a review",
            allowDup: true,
            reviewOf: review.identifier,
            reviewRound: review.deliveryRound,
            actor: AGENT,
          }),
        (err) =>
          err.code === "VALIDATION_FAILED" &&
          err.details.field === "review_of" &&
          /cannot itself be reviewed/.test(err.message),
      );
    });
  });

  it("returns the existing review card on a retried create after the original leaves in_review", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      deliverCard(commands, original);
      const idem = `loop-review|${original.identifier}|r${original.deliveryRound}`;
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        reviewOf: original.identifier,
        reviewRound: original.deliveryRound,
        idem,
        actor: AGENT,
      });

      // The original moves on; a crashed loop retries the same idempotent
      // create. The short-circuit must return the existing row before the
      // marker guard re-checks the original's status/round.
      commands.moveStatus({ id: original.id, to: "in_progress", actor: AGENT });
      const retried = commands.createTask({
        projectId: "proj",
        title: "Review",
        reviewOf: original.identifier,
        reviewRound: 1,
        idem,
        actor: AGENT,
      });
      assert.equal(retried.id, review.id);
    });
  });
});

// ---------------------------------------------------------------------------
// 0031 — the per-card review decision
// ---------------------------------------------------------------------------

describe("commands/tasks — review decision (0031)", () => {
  const SYSTEM = { kind: "system", id: "Board" };

  /** Create, claim and deliver a card; returns the delivered in_review row. */
  function deliverOne(commands, projectId, title, actor = AGENT) {
    const task = commands.createTask({ projectId, title, actor });
    commands.claim({ id: task.id, actor });
    return commands.deliver({ taskId: task.id, report: report(), actor }).task;
  }

  it("resolves the card's own mode; there is no project default", async () => {
    await board(async ({ commands }) => {
      // A stale project field is ignored: the card's own value is the decision.
      commands.createProject({ id: "req", name: "Required", acceptance: "agent", actor: HUMAN });
      commands.createProject({ id: "off", name: "Off", acceptance: "off", actor: HUMAN });

      assert.equal(commands.createTask({ projectId: "req", title: "r", actor: AGENT }).acceptanceMode, "auto");
      assert.equal(commands.createTask({ projectId: "off", title: "o", actor: AGENT }).acceptanceMode, "auto");
      assert.equal(
        commands.createTask({ projectId: "off", title: "yes", actor: AGENT, acceptanceMode: "off" }).acceptanceMode,
        "off",
      );
      assert.equal(
        commands.createTask({ projectId: "req", title: "human", actor: AGENT, acceptanceMode: "human" }).acceptanceMode,
        "human",
      );
    });
  });

  it("falls an unresolved card back to auto, whatever created it", async () => {
    await board(async ({ commands }) => {
      const autoCard = commands.createTask({ projectId: "proj", title: "decide", actor: AGENT });
      assert.equal(autoCard.acceptanceMode, "auto");
      const humanCard = commands.createTask({ projectId: "proj", title: "human", actor: HUMAN, allowDup: true });
      assert.equal(humanCard.acceptanceMode, "auto", "human is opt-in, not the fallback");
    });
  });

  it("falls an unresolved epic back to auto — a container is reviewed too", async () => {
    await board(async ({ commands }) => {
      const epic = commands.createTask({ projectId: "proj", title: "epic", kind: "epic", actor: AGENT });
      assert.equal(epic.acceptanceMode, "auto");
      assert.equal(epic.kind, "epic");
    });
  });

  it("accepts human on a child at create and at update", async () => {
    await board(async ({ commands, repos }) => {
      commands.createProject({ id: "hum", name: "Human", acceptance: "human", actor: HUMAN });
      const epic = commands.createTask({ projectId: "proj", title: "Epic", kind: "epic", actor: AGENT });

      const child = commands.createTask({
        projectId: "proj",
        title: "child",
        parent: epic.identifier,
        acceptanceMode: "human",
        actor: HUMAN,
      });
      assert.equal(child.acceptanceMode, "human");
      // The project's stale `human` is not inherited by a quiet child.
      const quiet = commands.createTask({
        projectId: "hum",
        title: "quiet child",
        parent: epic.identifier,
        allowDup: true,
        actor: AGENT,
      });
      assert.equal(quiet.acceptanceMode, "auto");

      const offChild = commands.createTask({
        projectId: "proj",
        title: "off child",
        acceptanceMode: "off",
        allowDup: true,
        actor: AGENT,
      });
      commands.addRelation({ type: "parent", source: epic.id, target: offChild.id, actor: AGENT });
      // A card that already has a parent can be tightened to human.
      commands.updateTask({ id: offChild.id, acceptanceMode: "human", actor: HUMAN });
      assert.equal(repos.tasks.get(offChild.id).acceptanceMode, "human");
    });
  });

  it("forces a review card to 0 and refuses an opt-in", async () => {
    await board(async ({ commands }) => {
      const original = deliverOne(commands, "proj", "original");
      const review = commands.createTask({
        projectId: "proj",
        title: "review",
        reviewOf: original.identifier,
        reviewRound: original.deliveryRound,
        actor: AGENT,
      });
      assert.equal(review.acceptanceMode, "off");
      assert.throws(
        () =>
          commands.createTask({
            projectId: "proj",
            title: "review two",
            reviewOf: original.identifier,
            reviewRound: original.deliveryRound,
            actor: AGENT,
            acceptanceMode: "auto",
            // Bypass the creation idempotency guard (the first review card is
            // non-terminal and already holds the derived key) so the resolver
            // is the thing that refuses.
            allowDup: true,
          }),
        (err) => err.code === "VALIDATION_FAILED",
      );
    });
  });

  it("requires an approved current-round review before done", async () => {
    await board(async ({ commands }) => {
      commands.createProject({ id: "req", name: "Required", actor: HUMAN });
      const original = deliverOne(commands, "req", "original");
      assert.equal(original.acceptanceMode, "auto");

      assert.throws(
        () => commands.moveStatus({ id: original.id, to: "done", actor: SYSTEM }),
        (err) => err.code === "REVIEW_REQUIRED",
      );

      const review = commands.createTask({
        projectId: "req",
        title: "review",
        reviewOf: original.identifier,
        reviewRound: original.deliveryRound,
        actor: AGENT,
      });
      assert.equal(review.acceptanceMode, "off", "a review card never requires its own review");
      commands.claim({ id: review.id, actor: AGENT });
      commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE\nlooks good",
          evidence: [
            { kind: "commit", sha: "dcd7d15" },
            { kind: "command", cmd: "node --test test/io.test.mjs", exit_code: 0 },
          ],
        }),
        actor: AGENT,
      });

      const done = commands.moveStatus({ id: original.id, to: "done", actor: SYSTEM });
      assert.equal(done.status, "done");
    });
  });

  it("lets a human waive with a reason, and refuses an agent", async () => {
    await board(async ({ db, commands }) => {
      commands.createProject({ id: "req", name: "Required", actor: HUMAN });
      const original = deliverOne(commands, "req", "original");

      assert.throws(
        () =>
          commands.updateTask({
            id: original.id,
            acceptanceMode: "off",
            reason: "documentation only",
            actor: AGENT,
          }),
        (err) => err.code === "ACCEPTANCE_FORBIDDEN",
      );
      assert.throws(
        () => commands.updateTask({ id: original.id, acceptanceMode: "off", actor: HUMAN }),
        (err) => err.code === "VALIDATION_FAILED",
      );

      const waived = commands.updateTask({
        id: original.id,
        acceptanceMode: "off",
        reason: "documentation only",
        actor: HUMAN,
      });
      assert.equal(waived.acceptanceMode, "off");
      assert.ok(activitiesFor(db, original.id).includes("acceptance_override"));
      assert.equal(commands.moveStatus({ id: original.id, to: "done", actor: HUMAN }).status, "done");
    });
  });

  it("refuses a waiver while a current-round review is open", async () => {
    await board(async ({ commands }) => {
      commands.createProject({ id: "req", name: "Required", actor: HUMAN });
      const original = deliverOne(commands, "req", "original");
      commands.createTask({
        projectId: "req",
        title: "review",
        reviewOf: original.identifier,
        reviewRound: original.deliveryRound,
        actor: AGENT,
      });
      assert.throws(
        () =>
          commands.updateTask({
            id: original.id,
            acceptanceMode: "off",
            reason: "please skip",
            actor: HUMAN,
          }),
        (err) => err.code === "REVIEW_PENDING",
      );
    });
  });

  it("lets an agent tighten an off card, and refuses to loosen a human card", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "escalate",
        acceptanceMode: "off",
        actor: AGENT,
      });
      assert.equal(
        commands.updateTask({ id: task.id, acceptanceMode: "auto", actor: AGENT }).acceptanceMode,
        "auto",
      );

      const human = commands.createTask({
        projectId: "proj",
        title: "human",
        acceptanceMode: "human",
        allowDup: true,
        actor: AGENT,
      });
      assert.throws(
        () => commands.updateTask({ id: human.id, acceptanceMode: "off", actor: AGENT }),
        (err) => err.code === "ACCEPTANCE_FORBIDDEN",
      );
    });
  });
});

describe("commands/tasks — acceptance snapshot (0032)", () => {
  it("seeds the frozen baseline from meta.acceptance, legacy text, and the 60-item cap", async () => {
    await board(async ({ commands }) => {
      const modern = commands.createTask({
        projectId: "proj",
        title: "modern",
        meta: { acceptance: [" a ", "b", "A", ""] },
        actor: AGENT,
      });
      assert.deepEqual(modern.acceptance, ["a", "b"]);
      assert.equal(modern.acceptanceRevision, 1);

      const legacy = commands.createTask({
        projectId: "proj",
        title: "legacy",
        meta: {
          acceptance_legacy: [
            { text: "old one", checked: true },
            { text: "old two", checked: false },
          ],
        },
        actor: AGENT,
      });
      assert.deepEqual(legacy.acceptance, ["old one", "old two"]);
      assert.equal(legacy.acceptanceRevision, 1);

      const capped = commands.createTask({
        projectId: "proj",
        title: "capped",
        meta: { acceptance: Array.from({ length: 200 }, (_, i) => `item ${i}`) },
        actor: AGENT,
      });
      assert.equal(capped.acceptance.length, 188, "the author cap reserves the review checklist's slots");

      const plain = commands.createTask({ projectId: "proj", title: "plain", actor: AGENT });
      assert.deepEqual(plain.acceptance, []);
      assert.equal(plain.acceptanceRevision, 0);
    });
  });

  it("freezes an over-long criterion whole at creation", async () => {
    await board(async ({ commands }) => {
      // The card's regression: a criterion longer than the must-fix bound and
      // carrying an astral character is stored exactly as written. A shortened
      // snapshot would have to be reproduced character for character later.
      const long = `${"x".repeat(380)}😀${"y".repeat(40)}`;
      const task = commands.createTask({
        projectId: "proj",
        title: "long criterion",
        meta: { acceptance: [long] },
        actor: AGENT,
      });
      assert.deepEqual(task.acceptance, [long]);
      assert.equal(task.acceptance[0].isWellFormed(), true);
      assert.deepEqual(commands.getTask({ id: task.id }).acceptance, [long], "the stored snapshot is the whole text");
    });
  });

  it("freezes a shortened reject item with a marker, and the gate names the truncation", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "rework",
        meta: { acceptance: ["a"] },
        acceptanceMode: "off",
        actor: AGENT,
      });
      // A reviewer's numbered finding longer than the per-item bound becomes a
      // frozen criterion. It must carry the marker, and the report that copies
      // the reviewer's full sentence must be refused by name.
      const finding = `**plan deviation** — ${"x".repeat(500)}`;
      const [frozen] = mustFixItems(`1. ${finding}`);
      assert.ok(frozen.endsWith(ACCEPTANCE_TRUNCATION_MARKER));
      const updated = commands.updateTask({ id: task.id, acceptance: [frozen], actor: AGENT });
      assert.deepEqual(updated.acceptance, ["a", frozen]);
      assert.equal(updated.acceptanceRevision, 2);
      const raised = db
        .prepare("SELECT changes_json FROM task_activities WHERE task_id = ? AND event = 'acceptance_changed'")
        .get(task.id);
      assert.match(raised.changes_json, /truncated/, "the stored criterion carries its own marker");

      commands.claim({ id: task.id, actor: AGENT });
      commands.deliver({
        taskId: task.id,
        report: report({
          acceptance: [
            { text: "a", status: "met" },
            { text: finding, status: "met", note: "ran it (evidence[1])" },
          ],
        }),
        actor: AGENT,
      });
      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "done", actor: HUMAN }),
        (err) => {
          assert.equal(err.code, "ACCEPTANCE_INCOMPLETE");
          assert.deepEqual(err.details.truncated, [frozen]);
          assert.equal(err.details.missing.length, 1);
          assert.equal(err.details.missing[0].truncated, true);
          assert.match(err.hint.fix, /truncated/i);
          assert.match(err.hint.fix, /report template/);
          return true;
        },
      );

      // A new round that copies the frozen text verbatim is covered: the card
      // can be reviewed and closed like any other.
      commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      commands.deliver({
        taskId: task.id,
        report: report({
          acceptance: [
            { text: "a", status: "met" },
            { text: frozen, status: "met", note: "ran it (evidence[1])" },
          ],
        }),
        actor: AGENT,
      });
      commands.moveStatus({ id: task.id, to: "done", actor: HUMAN });
      assert.equal(commands.getTask({ id: task.id }).status, "done");
    });
  });

  it("seeds an empty snapshot at claim from a meta value written outside the command", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "derived at claim", actor: AGENT });
      db.prepare("UPDATE tasks SET meta_json = ? WHERE id = ?").run(
        JSON.stringify({ acceptance: ["derived one", "derived two"] }),
        task.id,
      );
      const claimed = commands.claim({ id: task.id, actor: AGENT }).task;
      assert.deepEqual(claimed.acceptance, ["derived one", "derived two"]);
      assert.equal(claimed.acceptanceRevision, 1);
    });
  });

  it("appends idempotently, and lets only a human prune with a reason and the current revision", async () => {
    await board(async ({ db, commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "baseline",
        meta: { acceptance: ["a"] },
        actor: AGENT,
      });
      const appended = commands.updateTask({ id: task.id, acceptance: ["a", "b"], actor: AGENT });
      assert.deepEqual(appended.acceptance, ["a", "b"]);
      assert.equal(appended.acceptanceRevision, 2);
      assert.ok(activitiesFor(db, task.id).includes("acceptance_changed"));

      assert.throws(
        () => commands.updateTask({ id: task.id, acceptance: ["b"], actor: AGENT }),
        (err) => err.code === "VALIDATION_FAILED",
        "a no-op append is not a write",
      );

      assert.throws(
        () =>
          commands.updateTask({
            id: task.id,
            acceptanceDrop: ["a"],
            reason: "the operator narrowed the scope",
            actor: AGENT,
          }),
        (err) => err.code === "ACCEPTANCE_PRUNE_FORBIDDEN",
      );

      assert.throws(
        () =>
          commands.updateTask({
            id: task.id,
            acceptanceDrop: ["a"],
            reason: "short",
            actor: HUMAN,
          }),
        (err) => err.code === "VALIDATION_FAILED",
      );

      const pruned = commands.updateTask({
        id: task.id,
        acceptanceDrop: ["a"],
        reason: "the operator narrowed the scope",
        acceptanceRevision: appended.acceptanceRevision,
        actor: HUMAN,
      });
      assert.deepEqual(pruned.acceptance, ["b"]);
      assert.equal(pruned.acceptanceRevision, 3);
      assert.ok(activitiesFor(db, task.id).includes("acceptance_pruned"));

      assert.throws(
        () =>
          commands.updateTask({
            id: task.id,
            acceptanceDrop: ["b"],
            reason: "the operator narrowed the scope",
            acceptanceRevision: 1,
            actor: HUMAN,
          }),
        (err) => err.code === "ACCEPTANCE_STALE_REVISION",
      );

      commands.claim({ id: task.id, actor: AGENT });
      commands.deliver({
        taskId: task.id,
        report: report({ acceptance: [{ text: "b", status: "met", note: "ran it (evidence[1])" }] }),
        actor: AGENT,
      });
      assert.throws(
        () => commands.updateTask({ id: task.id, acceptance: ["c"], actor: AGENT }),
        (err) => err.code === "ACCEPTANCE_LOCKED",
      );
    });
  });

  it("refuses done until the current-round report covers the baseline", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "gate",
        meta: { acceptance: ["a", "b"] },
        // Explicit off: the report gate is the subject here, not review.
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.claim({ id: task.id, actor: AGENT });
      commands.deliver({
        taskId: task.id,
        report: report({ acceptance: [{ text: "a", status: "met" }] }),
        actor: AGENT,
      });

      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "done", actor: HUMAN }),
        (err) => err.code === "ACCEPTANCE_INCOMPLETE" && err.details.missing[0].text === "b",
      );
      const preflight = commands.canMove({ taskId: task.id, to: "done" });
      assert.equal(preflight.ok, false);
      assert.equal(preflight.reason, "ACCEPTANCE_INCOMPLETE");

      // A rework starts a new round, so a complete report can be written.
      commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      commands.deliver({
        taskId: task.id,
        report: report({
          acceptance: [
            { text: "a", status: "met" },
            { text: "b", status: "met" },
          ],
        }),
        actor: AGENT,
      });
      commands.moveStatus({ id: task.id, to: "done", actor: HUMAN });
      assert.equal(commands.getTask({ id: task.id }).status, "done");
    });
  });

  it("names an unmatched report key, its normalised form and the closest frozen criterion", async () => {
    await board(async ({ commands }) => {
      const frozen = "the review report names .meerkat/QT-0063/plan.md";
      const typo = "the review report names .meekat/QT-0063/plan.md";
      const task = commands.createTask({
        projectId: "proj",
        title: "typo",
        meta: { acceptance: [frozen] },
        // The subject is the coverage refusal, not review evidence.
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.claim({ id: task.id, actor: AGENT });
      commands.deliver({
        taskId: task.id,
        report: report({
          acceptance: [{ text: typo, status: "met", note: "ran it (evidence[1])" }],
        }),
        actor: AGENT,
      });

      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "done", actor: HUMAN }),
        (err) => {
          assert.equal(err.code, "ACCEPTANCE_INCOMPLETE");
          // The verdict is unchanged: the frozen key is missing, the typo is extra.
          assert.equal(err.details.missing[0].text, frozen);
          assert.equal(err.details.extra[0].text, typo);
          const [mismatch] = err.details.mismatches;
          assert.equal(mismatch.report, typo);
          assert.equal(mismatch.normalized, typo.toLowerCase());
          assert.equal(mismatch.closest, frozen);
          assert.equal(mismatch.distance, 1);
          assert.match(mismatch.hint, /spelling difference/);
          assert.match(mismatch.hint, /meekat/);
          assert.match(mismatch.hint, /meerkat/);
          return true;
        },
      );
      assert.equal(commands.canMove({ taskId: task.id, to: "done" }).reason, "ACCEPTANCE_INCOMPLETE");

      // A corrected report still matches exactly as before.
      commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      commands.deliver({
        taskId: task.id,
        report: report({
          acceptance: [{ text: frozen, status: "met", note: "ran it (evidence[1])" }],
        }),
        actor: AGENT,
      });
      commands.moveStatus({ id: task.id, to: "done", actor: HUMAN });
      assert.equal(commands.getTask({ id: task.id }).status, "done");
    });
  });

  it("blocks partial/not_met, accepts a noted not_applicable, and refuses a bare one at delivery", async () => {
    await board(async ({ commands }) => {
      const partial = commands.createTask({
        projectId: "proj",
        title: "partial",
        meta: { acceptance: ["a"] },
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.claim({ id: partial.id, actor: AGENT });
      commands.deliver({
        taskId: partial.id,
        report: report({
          acceptance: [{ text: "a", status: "partial" }],
          leftovers: "the remaining part is scheduled next round",
        }),
        actor: AGENT,
      });
      assert.throws(
        () => commands.moveStatus({ id: partial.id, to: "done", actor: HUMAN }),
        (err) => err.code === "ACCEPTANCE_INCOMPLETE" && err.details.blocking[0].status === "partial",
      );

      const notApplicable = commands.createTask({
        projectId: "proj",
        title: "not applicable",
        meta: { acceptance: ["a"] },
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.claim({ id: notApplicable.id, actor: AGENT });
      assert.throws(
        () =>
          commands.deliver({
            taskId: notApplicable.id,
            report: report({ acceptance: [{ text: "a", status: "not_applicable" }] }),
            actor: AGENT,
          }),
        (err) => err.code === "REPORT_NOT_APPLICABLE_NOTE",
      );
      commands.deliver({
        taskId: notApplicable.id,
        report: report({
          acceptance: [{ text: "a", status: "not_applicable", note: "canceled by the operator" }],
        }),
        actor: AGENT,
      });
      commands.moveStatus({ id: notApplicable.id, to: "done", actor: HUMAN });
      assert.equal(commands.getTask({ id: notApplicable.id }).status, "done");
    });
  });

  it("keeps an empty baseline vacuous, but a waiver does not satisfy a non-empty one", async () => {
    await board(async ({ commands }) => {
      const empty = commands.createTask({
        projectId: "proj",
        title: "empty",
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.claim({ id: empty.id, actor: AGENT });
      commands.moveStatus({
        id: empty.id,
        to: "in_review",
        noReport: true,
        reason: "delivered under an audited waiver",
        actor: AGENT,
      });
      commands.moveStatus({ id: empty.id, to: "done", actor: HUMAN });
      assert.equal(commands.getTask({ id: empty.id }).status, "done");

      const waived = commands.createTask({
        projectId: "proj",
        title: "waived",
        meta: { acceptance: ["a"] },
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.claim({ id: waived.id, actor: AGENT });
      commands.moveStatus({
        id: waived.id,
        to: "in_review",
        noReport: true,
        reason: "delivered under an audited waiver",
        actor: AGENT,
      });
      assert.throws(
        () => commands.moveStatus({ id: waived.id, to: "done", actor: HUMAN }),
        (err) => err.code === "ACCEPTANCE_UNVERIFIED" && err.details.waived === true,
      );

      // The repair is a current-round report in the same round.
      commands.writeReport({
        taskId: waived.id,
        report: report({ acceptance: [{ text: "a", status: "met" }] }),
        actor: AGENT,
      });
      commands.moveStatus({ id: waived.id, to: "done", actor: HUMAN });
      assert.equal(commands.getTask({ id: waived.id }).status, "done");
    });
  });

  it("requires an APPROVE report to cover the original's baseline", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "reviewed",
        meta: { acceptance: ["a", "b"] },
        acceptanceMode: "auto",
        actor: AGENT,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({
        taskId: original.id,
        report: report({
          acceptance: [
            { text: "a", status: "met", note: "evidence[1]" },
            { text: "b", status: "met", note: "evidence[1]" },
          ],
        }),
        actor: AGENT,
      });

      const review = commands.createTask({
        projectId: "proj",
        title: "review",
        reviewOf: original.identifier,
        reviewRound: 1,
        actor: AGENT,
      });
      assert.deepEqual(review.acceptance, [], "this fixture's review card has no copied baseline");
      commands.claim({ id: review.id, actor: AGENT });
      commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE\n\nEverything checked; b has no evidence.",
          acceptance: [{ text: "a", status: "met", note: "evidence[1]" }],
          evidence: [
            { kind: "commit", sha: "dcd7d15" },
            { kind: "command", cmd: "node --test test/io.test.mjs", exit_code: 0 },
          ],
        }),
        actor: AGENT,
      });
      commands.moveStatus({ id: review.id, to: "done", actor: HUMAN });

      assert.throws(
        () => commands.moveStatus({ id: original.id, to: "done", actor: HUMAN }),
        (err) => err.code === "ACCEPTANCE_INCOMPLETE" && err.details.source === "review",
      );
    });
  });

  it("refuses an APPROVE whose own delivery report can never close the original", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "reviewed",
        meta: { acceptance: ["a", "b"] },
        acceptanceMode: "auto",
        actor: HUMAN,
      });
      commands.claim({ id: original.id, actor: AGENT });
      // `partial` is honest progress, so the delivery gate admits this report —
      // but the report binds its round, so no later `done` can be accepted from
      // it. An APPROVE written over it would freeze the card for ever: the close
      // gate refuses the move and no action asks the worker for a new round.
      commands.deliver({
        taskId: original.id,
        report: report({
          acceptance: [
            { text: "a", status: "met", note: "evidence[1] — the run" },
            { text: "b", status: "partial", note: "the gate has not run yet" },
          ],
          leftovers: "b: the container gate has not run yet",
        }),
        actor: AGENT,
      });

      const review = commands.createTask({
        projectId: "proj",
        title: "review",
        reviewOf: original.identifier,
        reviewRound: 1,
        actor: HUMAN,
      });
      commands.claim({ id: review.id, actor: AGENT });

      assert.throws(
        () =>
          commands.deliver({
            taskId: review.id,
            report: report({
              conclusion: "VERDICT: APPROVE\n\nI ran the suite myself.",
              acceptance: [
                { text: "a", status: "met", note: "evidence[2]" },
                { text: "b", status: "met", note: "evidence[2]" },
              ],
              evidence: [
                { kind: "commit", sha: "dcd7d15" },
                { kind: "command", cmd: "node --test test/io.test.mjs", exit_code: 0 },
              ],
            }),
            actor: AGENT,
          }),
        (err) =>
          err.code === "ACCEPTANCE_INCOMPLETE" &&
          err.details.source === "delivery" &&
          err.details.blocking.some((item) => item.text === "b") &&
          /REJECT/.test(String(err.hint?.fix ?? "")),
        "the reviewer must be refused at the writer, not left with an unclosable verdict",
      );

      assert.deepEqual(
        commands.listReports({ taskId: review.id }),
        [],
        "the refusal rolls the verdict back; nothing is left to be misread",
      );

      // The same delivery still takes a REJECT: the honest verdict stays writable.
      commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: REJECT\n\nb is only partial.",
          acceptance: [
            { text: "a", status: "met", note: "evidence[2]" },
            { text: "b", status: "not_met", note: "the gate never ran" },
          ],
          leftovers: "b: the container gate never ran",
          evidence: [
            { kind: "commit", sha: "dcd7d15" },
            { kind: "command", cmd: "node --test test/io.test.mjs", exit_code: 0 },
          ],
        }),
        actor: AGENT,
      });
      assert.equal(commands.listReports({ taskId: review.id }).length, 1);
    });
  });

  it("refuses an APPROVE on a human card whose delivery can never close", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "a person closes this",
        meta: { acceptance: ["a", "b"] },
        acceptanceMode: "human",
        actor: HUMAN,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({
        taskId: original.id,
        report: report({
          acceptance: [
            { text: "a", status: "met", note: "evidence[1] — the run" },
            { text: "b", status: "partial", note: "a person decides" },
          ],
          leftovers: "b: a person decides",
        }),
        actor: AGENT,
      });

      const review = commands.createTask({
        projectId: "proj",
        title: "review",
        reviewOf: original.identifier,
        reviewRound: 1,
        actor: HUMAN,
      });
      commands.claim({ id: review.id, actor: AGENT });
      assert.throws(
        () =>
          commands.deliver({
            taskId: review.id,
            report: report({ conclusion: "VERDICT: APPROVE\n\nA person closes this one." }),
            actor: AGENT,
          }),
        (err) => {
          assert.equal(err.code, "ACCEPTANCE_INCOMPLETE");
          assert.equal(err.details.blockedApproval, review.identifier);
          return true;
        },
      );
    });
  });

  it("records an APPROVE on a complete human card without applying it", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "a person closes this",
        meta: { acceptance: ["a", "b"] },
        acceptanceMode: "human",
        actor: HUMAN,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({
        taskId: original.id,
        report: report({
          acceptance: [
            { text: "a", status: "met", note: "evidence[1] — the run" },
            { text: "b", status: "met", note: "evidence[1] — the run" },
          ],
        }),
        actor: AGENT,
      });

      const review = commands.createTask({
        projectId: "proj",
        title: "review",
        reviewOf: original.identifier,
        reviewRound: 1,
        actor: HUMAN,
      });
      commands.claim({ id: review.id, actor: AGENT });
      commands.deliver({
        taskId: review.id,
        report: report({ conclusion: "VERDICT: APPROVE\n\nA person closes this one." }),
        actor: AGENT,
      });
      assert.equal(commands.listReports({ taskId: review.id }).length, 1);
      // The command only records the review; the loop's `record_verdict` action
      // closes the review and leaves the original for the person.
      assert.equal(commands.getTask({ id: original.id }).status, "in_review");
    });
  });

  it("does not restate a refusal that is not a coverage failure", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "delivered without a report",
        meta: { acceptance: ["a"] },
        acceptanceMode: "auto",
        actor: HUMAN,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({
        taskId: original.id,
        noReport: true,
        reason: "no report available for this round",
        actor: AGENT,
      });
      assert.equal(commands.getTask({ id: original.id }).status, "in_review");

      const review = commands.createTask({
        projectId: "proj",
        title: "review",
        reviewOf: original.identifier,
        reviewRound: 1,
        actor: HUMAN,
      });
      commands.claim({ id: review.id, actor: AGENT });
      assert.throws(
        () =>
          commands.deliver({
            taskId: review.id,
            report: report({ conclusion: "VERDICT: APPROVE\n\nlooks fine" }),
            actor: AGENT,
          }),
        (err) => err.code === "ACCEPTANCE_UNVERIFIED",
        "a missing report keeps its own code; only a coverage failure is re-aimed",
      );
    });
  });
});

describe("commands/tasks — a claim must point at its evidence", () => {
  const SYSTEM = { kind: "system", id: "Board" };
  const AGENT_ACTOR = { kind: "agent", id: "linus" };
  const REVIEWER = { kind: "agent", id: "jobs" };

  /** A report whose one criterion is `met` with the given note. */
  const claimReport = (note) => ({
    conclusion: "Done.",
    acceptance: [{ text: "domain has no Node I/O", status: "met", note }],
    evidence: [{ kind: "commit", sha: "dcd7d15" }],
    author: AGENT_ACTOR,
  });

  it("refuses an auto card's anchorless met at delivery, and lets an off card keep its lighter contract", async () => {
    for (const [mode, expected] of [
      ["auto", "ACCEPTANCE_INCOMPLETE"],
      ["off", null],
    ]) {
      await board(async ({ commands }) => {
        const task = commands.createTask({
          projectId: "proj",
          title: "Ship it",
          acceptanceMode: mode,
          meta: { acceptance: ["domain has no Node I/O"] },
          actor: AGENT_ACTOR,
        });
        commands.claim({ id: task.id, actor: AGENT_ACTOR });
        let code = null;
        try {
          commands.deliver({ taskId: task.id, report: claimReport("looks right"), actor: AGENT_ACTOR });
        } catch (err) {
          code = err.code;
        }
        assert.equal(code, expected);
      });
    }
  });

  // The delivery gate is a service rule, so a raw writer walks past it. The
  // acceptance gate is the backstop for a row that got in anyway, and it still
  // names the item and the fix.
  it("names the unsupported item and how to fix it, on a report written around the command", async () => {
    await board(async ({ commands, db }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Ship it",
        acceptanceMode: "auto",
        meta: { acceptance: ["domain has no Node I/O"] },
        actor: AGENT_ACTOR,
      });
      commands.claim({ id: task.id, actor: AGENT_ACTOR });
      // The claim registered the actor with a generated id, so the report's FK
      // has to name that row — not the fixture's display string.
      const authorId = db.prepare("SELECT id FROM actors WHERE normalized_name = ?").get("linus").id;
      insertReport(db, {
        task_id: task.id,
        round: task.deliveryRound,
        acceptance_json: JSON.stringify([
          { text: "domain has no Node I/O", status: "met", note: "I ran it, trust me" },
        ]),
        evidence_json: JSON.stringify([{ kind: "commit", sha: "dcd7d15" }]),
        author_id: authorId,
      });
      commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT_ACTOR });

      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "done", actor: SYSTEM }),
        (err) =>
          err.code === "ACCEPTANCE_INCOMPLETE" &&
          err.details.unsupported[0].reason === "no_anchor" &&
          /evidence\[1\]/.test(err.hint.fix),
      );
    });
  });

  it("refuses an APPROVE whose reviewer ran no command", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original",
        acceptanceMode: "auto",
        meta: { acceptance: ["domain has no Node I/O"] },
        actor: AGENT_ACTOR,
      });
      commands.claim({ id: original.id, actor: AGENT_ACTOR });
      commands.deliver({
        taskId: original.id,
        report: {
          conclusion: "Done.",
          acceptance: [{ text: "domain has no Node I/O", status: "met", note: "evidence[1] — the test" }],
          evidence: [{ kind: "command", cmd: "node --test test/io.test.mjs", exit_code: 0 }],
          author: AGENT_ACTOR,
        },
        actor: AGENT_ACTOR,
      });

      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        reviewOf: original.identifier,
        reviewRound: 1,
        actor: REVIEWER,
      });
      commands.claim({ id: review.id, actor: REVIEWER });
      commands.deliver({
        taskId: review.id,
        report: {
          conclusion: "VERDICT: APPROVE\n\nLooked at the diff.",
          acceptance: [{ text: "domain has no Node I/O", status: "met", note: "evidence[1]" }],
          evidence: [{ kind: "commit", sha: "dcd7d15" }],
          author: REVIEWER,
        },
        actor: REVIEWER,
      });
      commands.moveStatus({ id: review.id, to: "done", actor: HUMAN });

      assert.throws(
        () => commands.moveStatus({ id: original.id, to: "done", actor: SYSTEM }),
        (err) => err.code === "ACCEPTANCE_INCOMPLETE" && err.details.reason === "no_command_evidence",
      );
    });
  });
});

describe("commands/tasks — atomic holdTask and releaseTask (Phase 6A)", () => {
  it("holdTask atomically comments, moves to blocked, and writes loop_hold meta", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Holdable task",
        assignee: AGENT.id,
        assigneeKind: "agent",
        actor: AGENT,
      });
      commands.claim({ id: task.id, actor: AGENT });

      const held = commands.holdTask({
        id: task.id,
        code: "HANDOFF_FAILED",
        blockedReason: "resource",
        reason: "the loop stopped dispatching after repeated failures",
        body: "Failed 3 times in a row.",
        holdAt: "2026-12-07T15:00:00.000Z",
        actor: { kind: "system", id: "Board" },
      });

      assert.equal(held.status, "blocked");
      assert.equal(held.blockedReason, "resource");
      assert.equal(held.meta.loop_hold_code, "HANDOFF_FAILED");
      assert.equal(held.meta.loop_hold_at, "2026-12-07T15:00:00.000Z");

      const comments = commands.listComments({ taskId: task.id });
      assert.equal(comments.length, 1);
      assert.equal(comments[0].kind, "question");
      assert.equal(comments[0].body, "Failed 3 times in a row.");
    });
  });

  it("holdTask preserves existing Delta review meta and acceptance without overwriting (TP-0839)", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Original work card",
        assignee: AGENT.id,
        assigneeKind: "agent",
        acceptanceMode: "auto",
        meta: {
          acceptance: ["keeps original acceptance"],
          target: "src/module",
          flow: "B",
        },
        actor: AGENT,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({
        taskId: original.id,
        report: report({
          acceptance: [{ text: "keeps original acceptance", status: "met", note: "verified (evidence[1])" }],
        }),
        actor: AGENT,
      });

      const deltaMeta = {
        review_scope: "merge_resolution",
        landing_resolution_ref: "PROJ-0099",
        landing_resolution_round: "1",
        review_lane: "lane/PROJ-0099",
        review_base_sha: "1111111",
        review_target_sha: "2222222",
        flow: "B",
        target: "src/module",
      };
      const review = commands.createTask({
        projectId: "proj",
        title: "Delta review card",
        reviewOf: original.identifier,
        reviewRound: 1,
        assignee: "reviewer",
        assigneeKind: "agent",
        meta: deltaMeta,
        actor: { kind: "system", id: "Board" },
      });
      commands.claim({ id: review.id, actor: { kind: "agent", id: "reviewer" } });

      const held = commands.holdTask({
        id: review.id,
        code: "agent_no_delivery",
        blockedReason: "resource",
        body: "Reviewer exited without delivering.",
        holdAt: "2026-12-18T10:00:00.000Z",
        actor: { kind: "system", id: "Board" },
      });

      assert.equal(held.status, "blocked");
      assert.equal(held.meta.loop_hold_code, "agent_no_delivery");
      assert.equal(held.meta.loop_hold_at, "2026-12-18T10:00:00.000Z");
      assert.equal(held.meta.review_of, original.identifier);
      assert.equal(held.meta.review_round, 1);
      for (const [k, v] of Object.entries(deltaMeta)) {
        assert.equal(held.meta[k], v, `delta review meta.${k} must survive holdTask`);
      }

      // Release and hold a second time: loop_hold_* updates while delta meta stays intact.
      commands.moveStatus({ id: review.id, to: "todo", actor: HUMAN });
      commands.claim({ id: review.id, actor: { kind: "agent", id: "reviewer" } });
      const heldAgain = commands.holdTask({
        id: review.id,
        code: "retry_exhausted",
        blockedReason: "resource",
        holdAt: "2026-12-18T10:30:00.000Z",
        actor: { kind: "system", id: "Board" },
      });
      assert.equal(heldAgain.meta.loop_hold_code, "retry_exhausted");
      assert.equal(heldAgain.meta.loop_hold_at, "2026-12-18T10:30:00.000Z");
      for (const [k, v] of Object.entries(deltaMeta)) {
        assert.equal(heldAgain.meta[k], v, `delta review meta.${k} must survive a second holdTask`);
      }

      // Regular task carrying frozen meta.acceptance + custom meta keys survives holdTask cleanly.
      const regular = commands.createTask({
        projectId: "proj",
        title: "Card with acceptance and custom meta",
        assignee: AGENT.id,
        assigneeKind: "agent",
        meta: {
          acceptance: ["first criterion", "second criterion"],
          target: "src/core",
          stage_handoff: "required",
          custom_flag: "keep",
        },
        actor: AGENT,
      });
      commands.claim({ id: regular.id, actor: AGENT });
      const heldRegular = commands.holdTask({
        id: regular.id,
        code: "HANDOFF_FAILED",
        blockedReason: "resource",
        holdAt: "2026-12-18T11:00:00.000Z",
        actor: { kind: "system", id: "Board" },
      });
      assert.deepEqual(heldRegular.meta.acceptance, ["first criterion", "second criterion"]);
      assert.equal(heldRegular.meta.target, "src/core");
      assert.equal(heldRegular.meta.stage_handoff, "required");
      assert.equal(heldRegular.meta.custom_flag, "keep");
      assert.equal(heldRegular.meta.loop_hold_code, "HANDOFF_FAILED");
      assert.equal(heldRegular.meta.loop_hold_at, "2026-12-18T11:00:00.000Z");
    });
  });

  it("holdTask rolls back the comment and meta when the transition is refused", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Already terminal",
        assignee: AGENT.id,
        assigneeKind: "agent",
        actor: AGENT,
      });
      commands.moveStatus({ id: task.id, to: "canceled", actor: HUMAN });

      assert.throws(
        () =>
          commands.holdTask({
            id: task.id,
            code: "HANDOFF_FAILED",
            blockedReason: "resource",
            body: "Should roll back.",
            actor: { kind: "system", id: "Board" },
          }),
        (err) => err.code === "TERMINAL_STATE",
      );

      const after = commands.getTask({ id: task.id });
      assert.equal(after.status, "canceled");
      assert.equal(after.meta.loop_hold_code, undefined);
      assert.equal(commands.listComments({ taskId: task.id }).length, 0);
    });
  });

  it("releaseTask atomically moves to todo and appends a note comment, rolling back on refusal", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Releasable task",
        assignee: AGENT.id,
        assigneeKind: "agent",
        actor: AGENT,
      });
      commands.claim({ id: task.id, actor: AGENT });

      const released = commands.releaseTask({
        id: task.id,
        reason: "transient failure; returned to the queue",
        body: "Worker exited cleanly mid-turn.",
        actor: { kind: "system", id: "Board" },
      });

      assert.equal(released.status, "todo");
      const comments = commands.listComments({ taskId: task.id });
      assert.equal(comments.length, 1);
      assert.equal(comments[0].kind, "note");
      assert.equal(comments[0].body, "Worker exited cleanly mid-turn.");

      // Releasing a card already in todo is refused and must not append a second comment.
      assert.throws(
        () =>
          commands.releaseTask({
            id: task.id,
            reason: "should fail",
            body: "Must not persist.",
            actor: { kind: "system", id: "Board" },
          }),
        (err) => err.code === "INVALID_TRANSITION",
      );
      assert.equal(commands.listComments({ taskId: task.id }).length, 1);
    });
  });
});

describe("commands/tasks — atomic settleReview (Phase 6B)", () => {
  it("settleReview(approve) atomically writes meta, note, moves original to done, and closes review card", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Work item",
        assignee: AGENT.id,
        assigneeKind: "agent",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });

      const review = commands.createTask({
        projectId: "proj",
        title: "Review item",
        reviewOf: original.identifier,
        reviewRound: 1,
        assignee: "reviewer",
        assigneeKind: "agent",
        actor: { kind: "system", id: "Board" },
      });
      commands.claim({ id: review.id, actor: { kind: "agent", id: "reviewer" } });
      commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE",
          evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
          author: { kind: "agent", id: "reviewer" },
        }),
        actor: { kind: "agent", id: "reviewer" },
      });

      const settled = commands.settleReview({
        id: original.id,
        outcome: "approve",
        reviewId: review.id,
        meta: { accepted_by: "reviewer", accepted_round: "1" },
        body: "Loop acceptance after review: VERDICT: APPROVE.",
        reviewNote: "Loop auto-accepted this review card.",
        actor: { kind: "system", id: "Board" },
      });

      assert.equal(settled.status, "done");
      assert.equal(settled.meta.accepted_by, "reviewer");
      assert.equal(settled.meta.accepted_round, "1");
      assert.equal(commands.getTask({ id: review.id }).status, "done");
      assert.equal(commands.listComments({ taskId: original.id }).length, 1);
      assert.equal(commands.listComments({ taskId: review.id }).length, 1);
    });
  });

  it("settleReview(approve) rolls back meta, comment, and review close when acceptance gate refuses", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Unreviewed auto item",
        assignee: AGENT.id,
        assigneeKind: "agent",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });

      // No review card exists -> moving auto card to done is refused by the acceptance gate.
      assert.throws(
        () =>
          commands.settleReview({
            id: original.id,
            outcome: "approve",
            meta: { accepted_by: "reviewer", accepted_round: "1" },
            body: "Should roll back.",
            actor: { kind: "system", id: "Board" },
          }),
        (err) => err.code === "REVIEW_REQUIRED",
      );

      const after = commands.getTask({ id: original.id });
      assert.equal(after.status, "in_review");
      assert.equal(after.meta.accepted_by, undefined);
      assert.equal(commands.listComments({ taskId: original.id }).length, 0);
    });
  });

  it("settleReview(record_verdict) writes verdict meta + note and closes review while keeping original in_review", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Human acceptance item",
        assignee: AGENT.id,
        assigneeKind: "agent",
        acceptanceMode: "human",
        actor: HUMAN,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });

      const review = commands.createTask({
        projectId: "proj",
        title: "Review for human item",
        reviewOf: original.identifier,
        reviewRound: 1,
        assignee: "reviewer",
        assigneeKind: "agent",
        actor: { kind: "system", id: "Board" },
      });
      commands.claim({ id: review.id, actor: { kind: "agent", id: "reviewer" } });
      commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE",
          evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
          author: { kind: "agent", id: "reviewer" },
        }),
        actor: { kind: "agent", id: "reviewer" },
      });

      const settled = commands.settleReview({
        id: original.id,
        outcome: "record_verdict",
        reviewId: review.id,
        meta: { review_verdict: "approve", review_verdict_round: "1" },
        body: "VERDICT: APPROVE recorded; awaiting human close.",
        reviewNote: "Closed review card after recording verdict.",
        actor: { kind: "system", id: "Board" },
      });

      assert.equal(settled.status, "in_review");
      assert.equal(settled.meta.review_verdict, "approve");
      assert.equal(settled.meta.review_verdict_round, "1");
      assert.equal(commands.getTask({ id: review.id }).status, "done");
      assert.equal(commands.listComments({ taskId: original.id }).length, 1);
    });
  });

  it("settleReview(reject_task) atomically bumps round, appends must-fix, returns to todo, and closes review", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Rejectable item",
        assignee: AGENT.id,
        assigneeKind: "agent",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });

      const review = commands.createTask({
        projectId: "proj",
        title: "Rejecting review",
        reviewOf: original.identifier,
        reviewRound: 1,
        assignee: "reviewer",
        assigneeKind: "agent",
        actor: { kind: "system", id: "Board" },
      });
      commands.claim({ id: review.id, actor: { kind: "agent", id: "reviewer" } });
      commands.deliver({
        taskId: review.id,
        report: report({ conclusion: "VERDICT: REJECT", author: { kind: "agent", id: "reviewer" } }),
        actor: { kind: "agent", id: "reviewer" },
      });

      const settled = commands.settleReview({
        id: original.id,
        outcome: "reject_task",
        reviewId: review.id,
        meta: { rework_round: "2", review_rejects: "1" },
        body: "Review rejected: fix edge case.",
        mustFix: ["Handle empty input cleanly"],
        reviewNote: "Closed review card after rework move.",
        actor: { kind: "system", id: "Board" },
      });

      assert.equal(settled.status, "todo");
      assert.equal(settled.deliveryRound, 2);
      assert.equal(settled.meta.rework_round, "2");
      assert.equal(settled.meta.review_rejects, "1");
      assert.ok(
        settled.acceptance.some((item) => (typeof item === "string" ? item : item?.text) === "Handle empty input cleanly"),
        "must-fix item appended to acceptance baseline",
      );
      assert.equal(commands.getTask({ id: review.id }).status, "done");
      const comments = commands.listComments({ taskId: original.id });
      assert.equal(comments.length, 1);
      assert.equal(comments[0].kind, "change");
    });
  });

  it("settleReview closes already-terminal review cards idempotently and rejects unrelated/self reviewId", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Terminal review target",
        assignee: AGENT.id,
        assigneeKind: "agent",
        acceptanceMode: "auto",
        actor: AGENT,
      });
      const unrelated = commands.createTask({
        projectId: "proj",
        title: "Unrelated card",
        assignee: AGENT.id,
        assigneeKind: "agent",
        allowDup: true,
        actor: AGENT,
      });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });

      const review = commands.createTask({
        projectId: "proj",
        title: "Already closed review",
        reviewOf: original.identifier,
        reviewRound: 1,
        assignee: "reviewer",
        assigneeKind: "agent",
        actor: { kind: "system", id: "Board" },
      });
      commands.claim({ id: review.id, actor: { kind: "agent", id: "reviewer" } });
      commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE",
          evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
          author: { kind: "agent", id: "reviewer" },
        }),
        actor: { kind: "agent", id: "reviewer" },
      });
      commands.moveStatus({ id: review.id, to: "done", actor: { kind: "system", id: "Board" } });

      // Self reviewId rejected.
      assert.throws(
        () =>
          commands.settleReview({
            id: original.id,
            outcome: "record_verdict",
            reviewId: original.id,
            actor: { kind: "system", id: "Board" },
          }),
        (err) => err?.code === "VALIDATION_FAILED",
      );

      // Unrelated reviewId rejected without touching unrelated card.
      assert.throws(
        () =>
          commands.settleReview({
            id: original.id,
            outcome: "record_verdict",
            reviewId: unrelated.id,
            actor: { kind: "system", id: "Board" },
          }),
        (err) => err?.code === "VALIDATION_FAILED",
      );
      assert.equal(commands.getTask({ id: unrelated.id }).status, "todo");

      // Already-terminal reviewId succeeds idempotently.
      const settled = commands.settleReview({
        id: original.id,
        outcome: "approve",
        reviewId: review.id,
        meta: { accepted_by: "reviewer", accepted_round: "1" },
        actor: { kind: "system", id: "Board" },
      });
      assert.equal(settled.status, "done");
      assert.equal(commands.getTask({ id: review.id }).status, "done");
    });
  });

  it("settleReview enforces ifVersion and target existence even on record_verdict without meta", async () => {
    await board(async ({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Version guarded card",
        assignee: AGENT.id,
        assigneeKind: "agent",
        acceptanceMode: "human",
        actor: AGENT,
      });
      commands.claim({ id: original.id, actor: AGENT });
      const delivered = commands.deliver({ taskId: original.id, report: report(), actor: AGENT });

      assert.throws(
        () =>
          commands.settleReview({
            id: "non-existent-id",
            outcome: "record_verdict",
            actor: { kind: "system", id: "Board" },
          }),
        (err) => err?.code === "NOT_FOUND",
      );

      assert.throws(
        () =>
          commands.settleReview({
            id: original.id,
            outcome: "record_verdict",
            ifVersion: delivered.version + 99,
            actor: { kind: "system", id: "Board" },
          }),
        (err) => err?.code === "VERSION_CONFLICT",
      );
    });
  });

  it("holdTask moves before commenting so awaiting + human fails fast without auto-resuming", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Awaiting human hold",
        assignee: AGENT.id,
        assigneeKind: "agent",
        actor: AGENT,
      });
      commands.claim({ id: task.id, actor: AGENT });
      const awaiting = commands.moveStatus({
        id: task.id,
        to: "awaiting",
        awaitingReason: "E1",
        question: "Need decision",
        actor: AGENT,
      });
      const beforeComments = commands.listComments({ taskId: task.id }).length;

      assert.throws(
        () =>
          commands.holdTask({
            id: task.id,
            code: "MANUAL_HOLD",
            body: "Holding while investigating",
            ifVersion: awaiting.version,
            actor: { kind: "human", id: "alice" },
          }),
        (err) => err?.code === "INVALID_TRANSITION",
      );
      assert.equal(commands.getTask({ id: task.id }).status, "awaiting");
      assert.equal(commands.listComments({ taskId: task.id }).length, beforeComments);
    });
  });

  it("settleReview preserves existing task meta across approve, auto_accept, record_verdict, and reject_task (TP-0839)", async () => {
    await board(async ({ commands }) => {
      const seedMeta = {
        acceptance: ["existing acceptance"],
        target: "src/core/tasks",
        flow: "B",
        stage_handoff: "required",
        review_gate: "node --test",
        custom_note: "keep-me",
      };
      const makeDelivered = (title, acceptanceMode) => {
        const card = commands.createTask({
          projectId: "proj",
          title,
          assignee: AGENT.id,
          assigneeKind: "agent",
          acceptanceMode,
          allowDup: true,
          meta: seedMeta,
          actor: acceptanceMode === "human" ? HUMAN : AGENT,
        });
        commands.claim({ id: card.id, actor: AGENT });
        commands.deliver({
          taskId: card.id,
          report: report({
            acceptance: [{ text: "existing acceptance", status: "met", note: "checked (evidence[1])" }],
          }),
          actor: AGENT,
        });
        return card;
      };
      const makeReview = (original, verdict) => {
        const review = commands.createTask({
          projectId: "proj",
          title: `Review ${original.identifier}`,
          reviewOf: original.identifier,
          reviewRound: 1,
          assignee: "reviewer",
          assigneeKind: "agent",
          actor: { kind: "system", id: "Board" },
        });
        commands.claim({ id: review.id, actor: { kind: "agent", id: "reviewer" } });
        commands.deliver({
          taskId: review.id,
          report: report({
            conclusion: `VERDICT: ${verdict}`,
            acceptance: [{ text: "existing acceptance", status: "met", note: "reviewed (evidence[1])" }],
            evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
            author: { kind: "agent", id: "reviewer" },
          }),
          actor: { kind: "agent", id: "reviewer" },
        });
        return review;
      };
      const assertSeedPreserved = (task, label) => {
        assert.deepEqual(task.meta.acceptance, seedMeta.acceptance, `${label}: acceptance preserved`);
        assert.equal(task.meta.target, seedMeta.target, `${label}: target preserved`);
        assert.equal(task.meta.flow, seedMeta.flow, `${label}: flow preserved`);
        assert.equal(task.meta.stage_handoff, seedMeta.stage_handoff, `${label}: stage_handoff preserved`);
        assert.equal(task.meta.review_gate, seedMeta.review_gate, `${label}: review_gate preserved`);
        assert.equal(task.meta.custom_note, seedMeta.custom_note, `${label}: custom_note preserved`);
      };

      // 1) auto_accept
      const autoCard = makeDelivered("Auto accept card", "off");
      const autoSettled = commands.settleReview({
        id: autoCard.id,
        outcome: "auto_accept",
        meta: { accepted_by: "loop", accepted_round: "1", auto_accepted: "1" },
        body: "Auto-accepted.",
        actor: { kind: "system", id: "Board" },
      });
      assert.equal(autoSettled.status, "done");
      assertSeedPreserved(autoSettled, "auto_accept");
      assert.equal(autoSettled.meta.auto_accepted, "1");

      // 2) approve
      const approveCard = makeDelivered("Approve card", "auto");
      const approveReview = makeReview(approveCard, "APPROVE");
      const approveSettled = commands.settleReview({
        id: approveCard.id,
        outcome: "approve",
        reviewId: approveReview.id,
        meta: { accepted_by: "reviewer", accepted_round: "1" },
        body: "Approved.",
        actor: { kind: "system", id: "Board" },
      });
      assert.equal(approveSettled.status, "done");
      assertSeedPreserved(approveSettled, "approve");
      assert.equal(approveSettled.meta.accepted_by, "reviewer");

      // 3) record_verdict
      const verdictCard = makeDelivered("Human verdict card", "human");
      const verdictReview = makeReview(verdictCard, "APPROVE");
      const verdictSettled = commands.settleReview({
        id: verdictCard.id,
        outcome: "record_verdict",
        reviewId: verdictReview.id,
        meta: { review_verdict: "approve", review_verdict_round: "1" },
        body: "Verdict recorded.",
        actor: { kind: "system", id: "Board" },
      });
      assert.equal(verdictSettled.status, "in_review");
      assertSeedPreserved(verdictSettled, "record_verdict");
      assert.equal(verdictSettled.meta.review_verdict, "approve");

      // 4) reject_task
      const rejectCard = makeDelivered("Reject card", "auto");
      const rejectReview = makeReview(rejectCard, "REJECT");
      const rejectSettled = commands.settleReview({
        id: rejectCard.id,
        outcome: "reject_task",
        reviewId: rejectReview.id,
        meta: { rework_round: "2", review_rejects: "1" },
        body: "Rejected.",
        mustFix: ["Add regression test"],
        actor: { kind: "system", id: "Board" },
      });
      assert.equal(rejectSettled.status, "todo");
      assertSeedPreserved(rejectSettled, "reject_task");
      assert.equal(rejectSettled.meta.rework_round, "2");
      assert.equal(rejectSettled.meta.review_rejects, "1");

      // 5) Trying to overwrite frozen meta.acceptance via settleReview is still refused and rolled back.
      assert.throws(
        () =>
          commands.settleReview({
            id: verdictCard.id,
            outcome: "record_verdict",
            meta: { acceptance: ["tampered"] },
            body: "Should roll back.",
            actor: { kind: "system", id: "Board" },
          }),
        (err) => err?.code === "VALIDATION_FAILED" && err?.details?.field === "meta.acceptance",
      );
      const afterRefusal = commands.getTask({ id: verdictCard.id });
      assertSeedPreserved(afterRefusal, "after tampered acceptance refusal");
      assert.equal(commands.listComments({ taskId: verdictCard.id }).length, 1);
    });
  });
});

describe("commands/reports — review card verdict author gate (TP-0568)", () => {
  const REVIEWER_ACTOR = { kind: "claude", id: "Reviewer" };
  const WORKER_ACTOR = { kind: "claude", id: "Worker" };

  function openAssignedReview(commands, originalOverrides = {}) {
    const original = commands.createTask({
      projectId: "proj",
      title: "Work item",
      acceptanceMode: "auto",
      actor: HUMAN,
      ...originalOverrides,
    });
    commands.claim({ id: original.id, actor: WORKER_ACTOR });
    commands.deliver({
      taskId: original.id,
      report: report({
        acceptance: originalOverrides.meta?.acceptance
          ? originalOverrides.meta.acceptance.map((text, idx) => ({
              text,
              status: originalOverrides._incomplete && idx === 1 ? "partial" : "met",
              note:
                originalOverrides._incomplete && idx === 1
                  ? "still working on it"
                  : "evidence[1] — the run",
            }))
          : [{ text: "domain has no Node I/O", status: "met", note: "evidence[1] — the run" }],
        ...(originalOverrides._incomplete ? { leftovers: "second criterion still partial" } : {}),
        author: WORKER_ACTOR,
      }),
      actor: WORKER_ACTOR,
    });
    const review = commands.createTask({
      projectId: "proj",
      title: `Review ${original.identifier}`,
      reviewOf: original.identifier,
      reviewRound: 1,
      assignee: "Reviewer",
      assigneeKind: "claude",
      actor: HUMAN,
    });
    commands.claim({ id: review.id, actor: REVIEWER_ACTOR });
    return { original, review };
  }

  it("refuses a review card deliver when an agent author does not match assignee (REVIEW_AUTHOR_MISMATCH)", async () => {
    await board(async ({ commands }) => {
      const { review } = openAssignedReview(commands);
      assert.throws(
        () =>
          commands.deliver({
            taskId: review.id,
            report: report({
              conclusion: "VERDICT: APPROVE\n\nChecked.",
              evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
              author: WORKER_ACTOR,
            }),
            actor: WORKER_ACTOR,
          }),
        (err) => {
          assert.equal(err.code, "REVIEW_AUTHOR_MISMATCH");
          assert.equal(err.http, 409);
          assert.equal(err.details.expected, "Reviewer");
          assert.equal(err.details.received, "Worker");
          assert.match(err.hint?.fix ?? "", /--agent Reviewer/);
          return true;
        },
      );
      // Transaction rolled back: no report written and card stayed in_progress.
      assert.equal(commands.listReports({ taskId: review.id }).length, 0);
      assert.equal(commands.getTask({ id: review.id }).status, "in_progress");
    });
  });

  it("allows a human author on any assigned review card", async () => {
    await board(async ({ commands }) => {
      const { review } = openAssignedReview(commands);
      const delivered = commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE\n\nHuman override.",
          evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
          author: HUMAN,
        }),
        actor: HUMAN,
      });
      assert.equal(delivered.task.status, "in_review");
      assert.equal(commands.listReports({ taskId: review.id }).length, 1);
    });
  });

  it("does not trigger on a non-review card (reviewOfId === null)", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Ordinary card",
        assignee: "Reviewer",
        assigneeKind: "claude",
        actor: HUMAN,
      });
      commands.claim({ id: task.id, actor: REVIEWER_ACTOR });
      const delivered = commands.deliver({
        taskId: task.id,
        report: report({ author: WORKER_ACTOR }),
        actor: WORKER_ACTOR,
      });
      assert.equal(delivered.task.status, "in_review");
      assert.equal(commands.listReports({ taskId: task.id }).length, 1);
    });
  });

  it("allows a review card deliver when author actor id equals assignee id", async () => {
    await board(async ({ commands }) => {
      const { review } = openAssignedReview(commands);
      const delivered = commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE\n\nReviewer checked.",
          evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
          author: REVIEWER_ACTOR,
        }),
        actor: REVIEWER_ACTOR,
      });
      assert.equal(delivered.task.status, "in_review");
      assert.equal(delivered.report.authorId, review.assigneeId);
    });
  });

  it("refuses a mismatched agent author on writeReport() as well, while allowing matching reviewer or human", async () => {
    await board(async ({ commands }) => {
      const { review } = openAssignedReview(commands);
      assert.throws(
        () =>
          commands.writeReport({
            taskId: review.id,
            report: report({
              conclusion: "VERDICT: REJECT\n\nMissing check.",
              author: WORKER_ACTOR,
            }),
            actor: WORKER_ACTOR,
          }),
        (err) => {
          assert.equal(err.code, "REVIEW_AUTHOR_MISMATCH");
          assert.equal(err.http, 409);
          assert.equal(err.details.expected, "Reviewer");
          assert.equal(err.details.received, "Worker");
          assert.match(err.hint?.fix ?? "", /--agent Reviewer/);
          return true;
        },
      );
      assert.equal(commands.listReports({ taskId: review.id }).length, 0);

      // Matching reviewer succeeds on writeReport().
      const written = commands.writeReport({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: REJECT\n\nReviewer wrote this.",
          author: REVIEWER_ACTOR,
        }),
        actor: REVIEWER_ACTOR,
      });
      assert.equal(written.report.authorId, review.assigneeId);
    });
  });

  it("runs author check before assertOriginalDeliverable so neither error code masks the other", async () => {
    await board(async ({ commands }) => {
      const { review } = openAssignedReview(commands, {
        meta: { acceptance: ["a", "b"] },
        _incomplete: true,
      });

      // Mismatched author + un-approvable original -> REVIEW_AUTHOR_MISMATCH wins first.
      assert.throws(
        () =>
          commands.deliver({
            taskId: review.id,
            report: report({
              conclusion: "VERDICT: APPROVE\n\nApproving anyway.",
              evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
              author: WORKER_ACTOR,
            }),
            actor: WORKER_ACTOR,
          }),
        (err) => err.code === "REVIEW_AUTHOR_MISMATCH",
      );

      // Matching author + un-approvable original -> passes author check, hits ACCEPTANCE_INCOMPLETE.
      assert.throws(
        () =>
          commands.deliver({
            taskId: review.id,
            report: report({
              conclusion: "VERDICT: APPROVE\n\nApproving anyway.",
              evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
              author: REVIEWER_ACTOR,
            }),
            actor: REVIEWER_ACTOR,
          }),
        (err) => err.code === "ACCEPTANCE_INCOMPLETE",
      );
    });
  });
});

describe("moveStatus — canceling a predecessor with open dependents (TP-0859)", () => {
  it("records discoverable notes on open dependents and openDependents in activity while keeping canceled-predecessor withholding intact", async () => {
    await board(async ({ commands, repos }) => {
      const pred = commands.createTask({
        projectId: "proj",
        title: "Predecessor",
        acceptanceMode: "off",
        actor: HUMAN,
      });
      const todoDep = commands.createTask({
        projectId: "proj",
        title: "Todo dependent",
        acceptanceMode: "off",
        actor: HUMAN,
      });
      const activeDep = commands.createTask({
        projectId: "proj",
        title: "Active dependent",
        acceptanceMode: "off",
        actor: HUMAN,
      });
      commands.claim({ id: activeDep.id, actor: AGENT });
      const doneDep = commands.createTask({
        projectId: "proj",
        title: "Finished dependent",
        acceptanceMode: "off",
        actor: HUMAN,
      });
      commands.claim({ id: doneDep.id, actor: AGENT });
      commands.deliver({
        taskId: doneDep.id,
        to: "done",
        report: report({ author: AGENT }),
        actor: AGENT,
      });

      const relTodo = commands.addRelation({
        type: "blocks",
        source: pred.id,
        target: todoDep.id,
        actor: HUMAN,
      });
      const relActive = commands.addRelation({
        type: "blocks",
        source: pred.id,
        target: activeDep.id,
        actor: HUMAN,
      });
      commands.addRelation({
        type: "blocks",
        source: pred.id,
        target: doneDep.id,
        actor: HUMAN,
      });

      const canceled = commands.moveStatus({ id: pred.id, to: "canceled", actor: HUMAN });
      assert.equal(canceled.status, "canceled");

      // Open dependents each receive a discoverable note authored by system:Board with relation id & remediation
      const todoComments = commands.listComments({ taskId: todoDep.id });
      assert.equal(todoComments.length, 1);
      assert.equal(todoComments[0].kind, "note");
      assert.equal(todoComments[0].authorKind, "system");
      assert.match(todoComments[0].body, /DEPENDENTS_OPEN/);
      assert.match(todoComments[0].body, new RegExp(pred.identifier));
      assert.match(todoComments[0].body, new RegExp(`#${relTodo.id}\\b`));
      assert.match(todoComments[0].body, /relation remove/);

      const activeComments = commands.listComments({ taskId: activeDep.id });
      assert.equal(activeComments.length, 1);
      assert.equal(activeComments[0].kind, "note");
      assert.equal(activeComments[0].authorKind, "system");
      assert.match(activeComments[0].body, new RegExp(`#${relActive.id}\\b`));

      // Already-terminal dependent is not spammed
      assert.equal(commands.listComments({ taskId: doneDep.id }).length, 0);

      // The canceled card's task_moved activity records the affected open dependents
      const activities = repos.activities.list({ taskId: pred.id, limit: 20 });
      const moveRow = activities.find((row) => row.event === "task_moved" && row.changes?.to === "canceled");
      assert.ok(moveRow, "task_moved activity exists");
      assert.deepEqual(
        moveRow.changes.openDependents.map((d) => d.identifier).sort(),
        [todoDep.identifier, activeDep.identifier].sort(),
      );

      // Documented semantic preserved: canceled predecessor still withholds dispatch
      const { candidates } = commands.listOrderedCandidates({
        assignee: "agent-1",
        includeUnassigned: true,
      });
      assert.equal(
        candidates.some((c) => c.identifier === todoDep.identifier),
        false,
        "canceled predecessor must still withhold todo dependent from candidates",
      );
    });
  });

  it("keeps an awaiting dependent in awaiting (and an in_progress question unanswered) when a human cancels its predecessor (TP-0859 R2)", async () => {
    await board(async ({ commands, repos }) => {
      const pred = commands.createTask({
        projectId: "proj",
        title: "Predecessor",
        acceptanceMode: "off",
        actor: HUMAN,
      });
      const awaitingDep = commands.createTask({
        projectId: "proj",
        title: "Awaiting dependent",
        acceptanceMode: "off",
        actor: HUMAN,
      });
      commands.claim({ id: awaitingDep.id, actor: AGENT });
      commands.moveStatus({
        id: awaitingDep.id,
        to: "awaiting",
        awaitingReason: "E3",
        question: "Which layout should this use?",
        actor: AGENT,
      });

      const inProgressDep = commands.createTask({
        projectId: "proj",
        title: "In-progress dependent with open question",
        acceptanceMode: "off",
        actor: HUMAN,
      });
      commands.claim({ id: inProgressDep.id, actor: AGENT });
      commands.addComment({
        taskId: inProgressDep.id,
        kind: "question",
        body: "Need confirmation before finishing?",
        actor: AGENT,
      });

      const relAwaiting = commands.addRelation({
        type: "blocks",
        source: pred.id,
        target: awaitingDep.id,
        actor: HUMAN,
      });
      const relInProgress = commands.addRelation({
        type: "blocks",
        source: pred.id,
        target: inProgressDep.id,
        actor: HUMAN,
      });

      commands.moveStatus({ id: pred.id, to: "canceled", actor: HUMAN });

      // 1. Awaiting dependent stays in `awaiting` — never auto-resumed by the system note
      const afterAwaiting = repos.tasks.get(awaitingDep.id);
      assert.equal(afterAwaiting.status, "awaiting", "human cancel must not silently resume an awaiting dependent");
      const awaitingActivities = repos.activities.list({ taskId: awaitingDep.id, limit: 20 });
      assert.equal(
        awaitingActivities.some((row) => row.event === "task_resumed"),
        false,
        "no task_resumed activity may be emitted",
      );
      const awaitingComments = commands.listComments({ taskId: awaitingDep.id });
      const awaitingNote = awaitingComments.find((c) => c.kind === "note" && /DEPENDENTS_OPEN/.test(c.body));
      assert.ok(awaitingNote, "DEPENDENTS_OPEN note is still recorded on the awaiting dependent");
      assert.equal(awaitingNote.authorKind, "system");
      assert.match(awaitingNote.body, new RegExp(`#${relAwaiting.id}\\b`));

      // 2. In-progress dependent keeps its question unanswered by any human
      const ipComments = commands.listComments({ taskId: inProgressDep.id });
      const ipNote = ipComments.find((c) => c.kind === "note" && /DEPENDENTS_OPEN/.test(c.body));
      assert.ok(ipNote, "DEPENDENTS_OPEN note is recorded on the in_progress dependent");
      assert.equal(ipNote.authorKind, "system");
      assert.match(ipNote.body, new RegExp(`#${relInProgress.id}\\b`));
      assert.equal(
        ipComments.some((c) => c.authorKind === "human"),
        false,
        "system note must not masquerade as a human reply",
      );
    });
  });

  it("omits openDependents and writes no notes when canceling a card with no open dependents", async () => {
    await board(async ({ commands, repos }) => {
      const standalone = commands.createTask({
        projectId: "proj",
        title: "Standalone",
        acceptanceMode: "off",
        actor: HUMAN,
      });
      commands.moveStatus({ id: standalone.id, to: "canceled", actor: HUMAN });
      const activities = repos.activities.list({ taskId: standalone.id, limit: 20 });
      const moveRow = activities.find((row) => row.event === "task_moved" && row.changes?.to === "canceled");
      assert.equal(moveRow.changes.openDependents, undefined);
    });
  });
});
