/**
 * Step 12 (continued): dictionary, relations, comments and sessions commands —
 * plus the one structural promise the card makes about the dictionary: there is
 * no management API.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";

import * as commandsModule from "../../../src/core/commands/index.mjs";
import { FORBIDDEN_DICTIONARY_COMMANDS, createCommands, createContext } from "../../../src/core/commands/index.mjs";
import { insertDeliveryReport } from "../../../src/core/commands/delivery-report.mjs";
import { resolveActorId } from "../../../src/core/commands/dictionary.mjs";
import { normalizeReportCreate } from "../../../src/core/domain/report.mjs";
import { processStartToken } from "../../../src/foundation/daemon-state.mjs";
import { createRepositories } from "../../../src/core/storage/repositories/index.mjs";
import {
  TS,
  TS2,
  actorName,
  cleanupTempDirs,
  countRows,
  ensureActor,
  makeTempDir,
  revision,
  withBoard,
} from "../../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const AGENT = { kind: "agent", id: "linus" };
const HUMAN = { kind: "human", id: "Terry" };

async function board(fn, { clock } = {}) {
  return withBoard(({ db }) => {
    const repos = createRepositories(db);
    const ctx = createContext({ db, repos, ...(clock === undefined ? {} : { clock }) });
    const commands = createCommands(ctx);
    commands.createProject({ id: "proj", name: "Project", actor: HUMAN });
    return fn({ db, repos, ctx, commands });
  });
}

const report = () => ({
  conclusion: "done",
  acceptance: [{ text: "x", status: "met", note: "ran it (evidence[1])" }],
  evidence: [{ kind: "commit", sha: "abc1234" }],
  author: AGENT,
});

describe("commands/dictionary — no management surface (V8)", () => {
  it("exposes only read commands for the dictionary", async () => {
    await board(({ commands }) => {
      for (const forbidden of FORBIDDEN_DICTIONARY_COMMANDS) {
        assert.equal(forbidden in commands, false, `${forbidden} must not exist`);
      }
      assert.equal(typeof commands.listActors, "function");
      // ...and not as module exports either.
      for (const name of Object.keys(commandsModule)) {
        assert.equal(/assignee|reporter/i.test(name) && /add|remove|rename|create/i.test(name), false, name);
      }
    });
  });

  it("resolves free text: reuse on a hit, create on a miss, refuse on ambiguity", async () => {
    await board(({ db, commands }) => {
      const first = commands.createTask({ projectId: "proj", title: "one", assignee: "Linus", actor: AGENT });
      const second = commands.createTask({ projectId: "proj", title: "two", assignee: "linus", actor: AGENT });
      assert.equal(second.assigneeId, first.assigneeId, "case and spacing do not matter");
      assert.equal(countRows(db, "actors"), 1);
      assert.equal(commands.listActors({})[0].useCount, 2, "using it again counts once more");

      commands.createTask({ projectId: "proj", title: "three", assignee: "Linus Torvalds", actor: AGENT });
      assert.equal(commands.listActors({ q: "torvalds" })[0].displayName, "Linus Torvalds");

      assert.throws(
        () => commands.createTask({ projectId: "proj", title: "four", assignee: "linu", actor: AGENT }),
        (err) => {
          assert.equal(err.code, "DICTIONARY_AMBIGUOUS");
          assert.deepEqual(
            err.details.candidates.map((c) => c.displayName),
            ["Linus", "Linus Torvalds"],
          );
          return true;
        },
      );
      assert.equal(countRows(db, "tasks"), 3, "the ambiguous create wrote no task");

      const forced = commands.createTask({
        projectId: "proj",
        title: "four",
        assignee: "linu",
        forceCreate: true,
        actor: AGENT,
      });
      assert.equal(commands.listActors({ q: "linu" }).length, 3);
      assert.equal(forced.assigneeId !== first.assigneeId, true);
    });
  });

  it("merges the assignee and reporter roles onto one actor row (0019)", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "one",
        assignee: "Sam",
        assigneeKind: "agent",
        reporter: "Sam",
        actor: AGENT,
      });
      // One table: the same name is ONE row whichever role names it, and both
      // columns point at it.
      assert.equal(task.assigneeId, task.reporterId);
      assert.equal(commands.listActors({}).length, 1);
    });
  });

  it("re-assigning through updateTask reuses the same entry", async () => {
    await board(({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "one", actor: AGENT });
      const updated = commands.updateTask({ id: task.id, assignee: "Linus", actor: AGENT });
      assert.equal(commands.listActors({}).length, 1);
      assert.equal(updated.assigneeId, commands.listActors({})[0].id);

      commands.updateTask({ id: task.id, assignee: "Linus", actor: AGENT });
      assert.equal(countRows(db, "actors"), 1, "the same name never duplicates");
      assert.equal(commands.listActors({})[0].useCount, 2);

      assert.throws(() => commands.updateTask({ id: task.id, actor: AGENT }), (err) => {
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.match(err.message, /nothing to update/);
        return true;
      });
    });
  });

  it("reports a concrete claimed_kind over generic assignee_kind='agent' on claim and heartbeat", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Work on antigravity",
        status: "todo",
        assignee: "Developer",
        assigneeKind: "agent",
        actor: HUMAN,
      });
      assert.equal(commands.listActors({ q: "developer" })[0].kind, "agent");

      commands.claim({
        id: task.id,
        actor: { kind: "antigravity", id: "Developer" },
      });
      assert.equal(
        commands.listActors({ q: "developer" })[0].kind,
        "antigravity",
        "concrete claimed_kind must beat generic assignee_kind='agent' on a timestamp tie",
      );

      commands.heartbeat({
        id: task.id,
        actor: { kind: "antigravity", id: "Developer" },
      });
      assert.equal(
        commands.listActors({ q: "developer" })[0].kind,
        "antigravity",
        "heartbeat advancing updated_at must not let generic assignee_kind='agent' shadow claimed_kind",
      );
    });
  });
});

describe("commands/relations", () => {
  /** A review card for a delivered original, so the phase-1 creation guard passes. */
  const makeReview = (commands) => {
    const original = commands.createTask({ projectId: "proj", title: "Original", actor: AGENT });
    commands.claim({ id: original.id, actor: AGENT });
    commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
    return commands.createTask({
      projectId: "proj",
      title: "Review",
      allowDup: true,
      reviewOf: original.identifier,
      reviewRound: original.deliveryRound,
      actor: AGENT,
    });
  };

  it("adds a parent edge, checking the container rule first", async () => {
    await board(({ db, commands }) => {
      const epic = commands.createTask({ projectId: "proj", title: "Epic", kind: "epic", actor: AGENT });
      const child = commands.createTask({ projectId: "proj", title: "Child", actor: AGENT });
      const plain = commands.createTask({ projectId: "proj", title: "Plain", actor: AGENT });

      assert.throws(
        () => commands.addRelation({ type: "parent", source: plain.id, target: child.id, actor: AGENT }),
        (err) => {
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.match(err.message, /only a container \(epic or evolution\) can be a parent/);
          return true;
        },
      );

      const relation = commands.addRelation({ type: "parent", source: epic.id, target: child.id, actor: AGENT });
      assert.equal(relation.type, "parent");
      assert.equal(relation.source, epic.id);
      assert.equal(relation.target, child.id);
      const activity = db.prepare("SELECT * FROM task_activities WHERE event='relation_added'").get();
      assert.equal(activity.task_id, child.id, "the activity hangs off the child");

      commands.removeRelation({ relationId: relation.id, actor: AGENT });
      const removed = db.prepare("SELECT * FROM task_activities WHERE event='relation_removed'").get();
      assert.equal(removed.task_id, child.id, "removal also hangs off the target");
      assert.deepEqual(JSON.parse(removed.changes_json), {
        relationId: relation.id,
        type: "parent",
        source: epic.id,
        target: child.id,
      });
    });
  });

  it("refuses a second parent, a cycle and a cross-project edge", async () => {
    await board(({ commands }) => {
      commands.createProject({ id: "oth", name: "Other", actor: HUMAN });
      const epic = commands.createTask({ projectId: "proj", title: "Epic", kind: "epic", actor: AGENT });
      const a = commands.createTask({ projectId: "proj", title: "A", kind: "epic", actor: AGENT });
      const b = commands.createTask({ projectId: "proj", title: "B", kind: "epic", actor: AGENT });
      const c = commands.createTask({ projectId: "proj", title: "C", actor: AGENT });
      const elsewhere = commands.createTask({ projectId: "oth", title: "Elsewhere", actor: AGENT });

      commands.addRelation({ type: "parent", source: epic.id, target: a.id, actor: AGENT });
      assert.throws(
        () => commands.addRelation({ type: "parent", source: c.id, target: a.id, actor: AGENT }),
        (err) => err.code === "VALIDATION_FAILED",
        "c is not an epic",
      );
      commands.addRelation({ type: "parent", source: a.id, target: b.id, actor: AGENT, force: true });
      assert.throws(
        () => commands.addRelation({ type: "parent", source: b.id, target: a.id, actor: AGENT, force: true }),
        (err) => {
          assert.equal(err.code, "RELATION_CYCLE");
          return true;
        },
      );
      assert.throws(
        () => commands.addRelation({ type: "related", source: a.id, target: elsewhere.id, actor: AGENT }),
        (err) => {
          assert.equal(err.code, "CROSS_PROJECT_RELATION");
          return true;
        },
      );
      assert.throws(
        () => commands.addRelation({ type: "blocks", source: a.id, target: "nope", actor: AGENT }),
        (err) => err.code === "NOT_FOUND",
      );
      assert.equal(c.id.length > 0, true);
    });
  });

  it("normalises `related`, lists the graph and removes an edge", async () => {
    await board(({ commands }) => {
      const a = commands.createTask({ projectId: "proj", title: "A", actor: AGENT });
      const b = commands.createTask({ projectId: "proj", title: "B", actor: AGENT });
      const relation = commands.addRelation({ type: "related", source: b.id, target: a.id, actor: AGENT });
      // Related edges are stored with a canonical direction (source < target),
      // whichever way round the caller asked for them.
      assert.deepEqual([relation.source, relation.target].sort(), [a.id, b.id].sort());
      assert.ok(relation.source < relation.target, "related is stored source < target");
      assert.throws(
        () => commands.addRelation({ type: "related", source: a.id, target: b.id, actor: AGENT }),
        (err) => err.code === "RELATION_DUPLICATE",
        "the same pair is the same edge, either way round",
      );

      const graph = commands.listRelations({ taskId: b.id });
      assert.equal(graph.relations.length, 1);
      assert.deepEqual(graph.relations[0], relation);

      assert.deepEqual(commands.removeRelation({ relationId: relation.id, actor: HUMAN }), {
        removed: true,
        relation,
      });
      assert.equal(commands.listRelations({ taskId: b.id }).relations.length, 0);
      assert.throws(() => commands.removeRelation({ relationId: relation.id, actor: HUMAN }), (err) => {
        assert.equal(err.code, "NOT_FOUND");
        return true;
      });
    });
  });

  it("finds the parent chain through identifiers", async () => {
    await board(({ commands }) => {
      const epic = commands.createTask({ projectId: "proj", title: "Epic", kind: "epic", actor: AGENT });
      const child = commands.createTask({ projectId: "proj", title: "Child", actor: AGENT });
      commands.addRelation({ type: "parent", source: "PROJ-0001", target: child.identifier, actor: AGENT });
      const graph = commands.listRelations({ taskId: child.identifier });
      assert.deepEqual(graph.ancestors.map((a) => a.identifier), [epic.identifier]);
    });
  });

  it("refuses a parent edge whose child is a review card", async () => {
    await board(({ commands }) => {
      const epic = commands.createTask({ projectId: "proj", title: "Epic", kind: "epic", actor: AGENT });
      const review = makeReview(commands);
      assert.throws(
        () => commands.addRelation({ type: "parent", source: epic.id, target: review.id, actor: AGENT }),
        (err) =>
          err.code === "VALIDATION_FAILED" &&
          err.details.field === "target" &&
          err.details.type === "parent" &&
          err.details.identifier === review.identifier,
      );
    });
  });

  it("refuses the same review-child edge even with force", async () => {
    await board(({ commands }) => {
      const epic = commands.createTask({ projectId: "proj", title: "Epic", kind: "epic", actor: AGENT });
      const review = makeReview(commands);
      assert.throws(
        () =>
          commands.addRelation({
            type: "parent",
            source: epic.id,
            target: review.id,
            actor: AGENT,
            force: true,
          }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "target",
      );
    });
  });

  it("attaches a human-accepted child like any other card", async () => {
    await board(({ commands }) => {
      const epic = commands.createTask({ projectId: "proj", title: "Epic", kind: "epic", actor: AGENT });
      const child = commands.createTask({
        projectId: "proj",
        title: "Human child",
        acceptanceMode: "human",
        actor: HUMAN,
      });
      commands.addRelation({ type: "parent", source: epic.id, target: child.id, actor: AGENT });
      assert.deepEqual(
        commands.listRelations({ taskId: child.id }).ancestors.map((task) => task.identifier),
        [epic.identifier],
      );
    });
  });

  it("still attaches agents and off cards as children of a nested epic", async () => {
    await board(({ commands }) => {
      const outer = commands.createTask({ projectId: "proj", title: "Outer", kind: "epic", actor: AGENT });
      const inner = commands.createTask({
        projectId: "proj",
        title: "Inner",
        kind: "epic",
        allowDup: true,
        actor: AGENT,
      });
      const card = commands.createTask({ projectId: "proj", title: "Card", allowDup: true, actor: AGENT });
      commands.addRelation({ type: "parent", source: outer.id, target: inner.id, actor: AGENT });
      commands.addRelation({ type: "parent", source: inner.id, target: card.id, actor: AGENT });
      assert.equal(commands.getTask({ id: inner.id }).acceptanceMode, "auto");
      assert.equal(commands.getTask({ id: outer.id }).acceptanceMode, "auto");
    });
  });

  it("refuses a parent edge whose source is a review card", async () => {
    await board(({ commands }) => {
      const review = makeReview(commands);
      // ADR 0014 — the marker and the kind are one fact, so a review cannot be
      // promoted to epic out from under the marker guard: the flip itself is
      // refused (the DB trigger and the domain check agree).
      assert.throws(
        () => commands.updateTask({ id: review.id, patch: { kind: "epic" }, actor: AGENT }),
        (err) => err.code === "REVIEW_OF_IMMUTABLE",
      );
      const child = commands.createTask({
        projectId: "proj",
        title: "Child",
        allowDup: true,
        actor: AGENT,
      });
      assert.throws(
        () => commands.addRelation({ type: "parent", source: review.id, target: child.id, actor: AGENT }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "source",
      );
    });
  });
});

describe("commands/comments", () => {
  it("appends a comment and records it once", async () => {
    await board(({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "one", actor: AGENT });
      // The author is already a dictionary entry, so the comment costs the row and
      // its audit row only (a first-ever author also creates its `actors` row).
      ensureActor(db, AGENT.id);
      const before = revision(db);
      const comment = commands.addComment({
        taskId: task.id,
        body: "Please confirm",
        kind: "discuss",
        actor: AGENT,
        refs: [task.identifier],
      });
      assert.equal(comment.kind, "discuss");
      assert.equal(revision(db), before + 2);
      assert.equal(
        db.prepare("SELECT COUNT(*) n FROM task_activities WHERE event='comment_added'").get().n,
        1,
      );
      assert.deepEqual(commands.listComments({ taskId: task.id }).map((c) => c.id), [comment.id]);
    });
  });

  it("keeps the human decision trail readable (I5)", async () => {
    await board(({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "one", actor: AGENT });
      commands.addComment({ taskId: task.id, body: "ship it", kind: "confirm", actor: HUMAN });
      commands.addComment({ taskId: task.id, body: "noted", kind: "note", actor: AGENT });
      commands.addComment({ taskId: task.id, body: "please confirm", kind: "confirm_request", actor: AGENT });
      const decisions = commands.listDecisions({ taskId: task.id });
      // author_id is an actor id since 0020 — the trail still reads as the person.
      assert.deepEqual(decisions.map((c) => actorName(db, c.authorId)), ["Terry"]);
      assert.equal(decisions[0].body, "ship it");
      assert.throws(() => commands.addComment({ taskId: "nope", body: "x", actor: AGENT }), (err) => err.code === "NOT_FOUND");
      assert.throws(() => commands.addComment({ taskId: task.id, body: "", actor: AGENT }), (err) => err.code === "VALIDATION_FAILED");
    });
  });

  it("any human comment answers an awaiting question and re-queues the card", async () => {
    await board(({ db, commands }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "Ask",
        assignee: "linus",
        assigneeKind: "agent",
        actor: AGENT,
      });
      commands.claim({ id: task.id, actor: AGENT });
      commands.moveStatus({
        id: task.id,
        to: "awaiting",
        awaitingReason: "E2",
        question: "which schema should the migration use?",
        actor: AGENT,
      });
      assert.equal(commands.getTask({ id: task.id }).status, "awaiting");

      // Any human comment is the answer now — the kind is not consulted.
      commands.addComment({ taskId: task.id, body: "probably v2", kind: "discuss", actor: HUMAN });
      const resumed = commands.getTask({ id: task.id });
      assert.equal(resumed.status, "todo");
      assert.equal(resumed.claimedBy, null);
      assert.equal(resumed.awaitingReason, null);
      assert.equal(resumed.deliveryRound, 1, "an answer is not a reopen");
      assert.equal(
        db.prepare("SELECT COUNT(*) n FROM task_activities WHERE event = 'task_resumed'").get().n,
        1,
      );
      // ...and the poll offers it again, which is the whole point of `todo`.
      assert.deepEqual(
        commands.listCandidates({ assignee: "linus" }).map((candidate) => candidate.id),
        [task.id],
      );

      // A later human comment on the now-todo card adds no second resume.
      commands.addComment({ taskId: task.id, body: "and one more thing", kind: "note", actor: HUMAN });
      assert.equal(commands.getTask({ id: task.id }).status, "todo");
      assert.equal(
        db.prepare("SELECT COUNT(*) n FROM task_activities WHERE event = 'task_resumed'").get().n,
        1,
      );

      // Re-escalation: the earlier question now has a later human comment, so an
      // agent entering awaiting must supply a NEW question.
      commands.moveStatus({ id: task.id, to: "in_progress", actor: AGENT });
      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "awaiting", awaitingReason: "E2", actor: AGENT }),
        (err) => err.code === "QUESTION_REQUIRED",
      );
    });
  });

  it("an agent decision never resumes the card", async () => {
    await board(async ({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "Ask", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      commands.moveStatus({
        id: task.id,
        to: "awaiting",
        awaitingReason: "E2",
        question: "is this the right table?",
        actor: AGENT,
      });
      commands.addComment({ taskId: task.id, body: "I decided v2 is fine", kind: "decision", actor: AGENT });
      assert.equal(commands.getTask({ id: task.id }).status, "awaiting", "the human's is the only decision");
    });
  });
});

describe("commands/agent-sessions", () => {
  it("registers, re-registers and closes a session", async () => {
    await board(({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "one", actor: AGENT });
      const session = commands.registerSession({
        taskId: task.id,
        seg: "seg2",
        owner: "linus",
        ownerKind: "claude",
        sessionId: "ff309028",
        pid: 4242,
        goal: "ship the drawer ordering",
      });
      assert.equal(session.status, "running");
      assert.equal(session.seg, "seg2");
      assert.equal(session.goal, "ship the drawer ordering");

      const again = commands.registerSession({
        taskId: task.id,
        seg: "seg2",
        owner: "linus",
        ownerKind: "claude",
        sessionId: "ff309028",
        phase: "verify",
      });
      assert.equal(again.id, session.id, "the natural key keeps one row");
      assert.equal(again.phase, "verify");
      assert.equal(again.goal, "ship the drawer ordering", "re-registering without a goal keeps it");

      const closed = commands.closeSession({ sessionId: session.id, actor: AGENT });
      assert.equal(closed.status, "closed");
      assert.deepEqual(commands.listSessions({ taskId: task.id }).map((s) => s.status), ["closed"]);
      assert.equal(
        db.prepare("SELECT COUNT(*) n FROM task_activities WHERE event LIKE 'session_%'").get().n,
        3,
      );
      assert.throws(() => commands.closeSession({ sessionId: "nope" }), (err) => err.code === "NOT_FOUND");
      assert.throws(
        () => commands.registerSession({ taskId: "nope", seg: "s", ownerKind: "claude", sessionId: "x" }),
        (err) => err.code === "NOT_FOUND",
      );
      // A session registered by identifier, with the owner defaulting to the actor.
      const byIdentifier = commands.registerSession({
        taskId: task.identifier,
        seg: "seg3",
        owner: "linus",
        ownerKind: "codex",
        sessionId: "abc",
        status: "failed",
      });
      assert.equal(byIdentifier.status, "failed");
      assert.equal(byIdentifier.taskId, task.id);
    });
  });

  it("close merges meta into the row and an old row without analytics closes untouched", async () => {
    await board(({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "close meta", actor: AGENT });
      const session = commands.registerSession({
        taskId: task.id,
        seg: "seg2",
        owner: "linus",
        ownerKind: "claude",
        sessionId: "ff309028",
        meta: { kind: "card-session", round: "1" },
      });
      const closed = commands.closeSession({
        sessionId: session.id,
        actor: AGENT,
        meta: { role: "Linus", duration_ms: "83412", outcome: "completed" },
      });
      // Shallow merge: the settle analytics join the registration keys, they do
      // not replace them (close is a merge, like every other session write).
      assert.deepEqual(closed.meta, {
        kind: "card-session",
        round: "1",
        role: "Linus",
        duration_ms: "83412",
        outcome: "completed",
      });

      // TP-0611 acceptance 3 — a row written before the analytics keys existed
      // closes the same way; the close that carries no meta touches nothing.
      const legacy = commands.registerSession({
        taskId: task.id,
        seg: "seg3",
        owner: "codex",
        ownerKind: "codex",
        sessionId: "abc",
      });
      const legacyClosed = commands.closeSession({ sessionId: legacy.id, actor: AGENT });
      assert.deepEqual(legacyClosed.meta, {}, "a legacy row closes with its meta intact");
      assert.deepEqual(
        db.prepare("SELECT meta_json FROM agent_sessions WHERE id = ?").get(legacy.id).meta_json,
        "{}",
      );

      // A non-object meta is refused on close exactly as on register.
      assert.throws(
        () => commands.closeSession({ sessionId: legacy.id, meta: "oops", actor: AGENT }),
        (err) => err.code === "VALIDATION_FAILED",
      );
    });
  });

  it("refuses a non-object meta on every registration path, with or without a pid", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "meta guard", actor: AGENT });
      for (const extra of [{ pid: process.pid }, {}]) {
        for (const meta of ["oops", ["a", "b"], null]) {
          assert.throws(
            () =>
              commands.registerSession({
                taskId: task.id,
                seg: "meta",
                owner: "linus",
                ownerKind: "claude",
                sessionId: "s-1",
                meta,
                ...extra,
              }),
            (err) => err.code === "VALIDATION_FAILED",
            `${JSON.stringify(meta)} with ${extra.pid === undefined ? "no pid" : "a pid"}`,
          );
        }
      }
      assert.deepEqual(commands.listSessions({ taskId: task.id }), [], "a refused write stores no row");
    });
  });
});

/** A pid no process owns: a child that has already exited and been reaped. */
function deadPid() {
  const child = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  assert.equal(child.status, 0);
  assert.ok(Number.isInteger(child.pid) && child.pid > 1);
  return child.pid;
}

describe("commands/agent-sessions — the dead-row reaper", () => {
  const register = (commands, task, input = {}) => commands.registerSession({
    taskId: task.id,
    seg: "worker",
    owner: "linus",
    ownerKind: "claude",
    sessionId: "s-1",
    ...input,
  });

  it("records the process start token at registration, and only when a pid is given", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "token", actor: AGENT });
      // A card holds one in-flight run (0014), so the no-pid shape below models a
      // fresh row on its own card — the state whose `meta` it actually tests.
      const tokenless = commands.createTask({ projectId: "proj", title: "tokenless", actor: AGENT });
      const token = processStartToken(process.pid);
      // A platform that cannot report a token writes null; `pidMatches` then
      // falls back to the pid-only answer, which is the recorded degradation.
      const withPid = register(commands, task, { pid: process.pid });
      assert.equal(withPid.meta.pid_start, token);

      const noPid = register(commands, tokenless, {});
      assert.equal("pid_start" in noPid.meta, false, "no pid means no token is written");

      // A re-registration that names a new (dead) pid overwrites the record;
      // the platform reports no token for a dead process, so the row degrades
      // to pid-only rather than keeping a token that is not this pid's. The same
      // natural key is the upsert path — no second in-flight row.
      const replaced = register(commands, task, { pid: deadPid() });
      assert.equal(replaced.meta.pid_start, null);
    });
  });

  it("reaps only a running row with a pid, past the grace, judged dead", async () => {
    let now = TS;
    await board(({ commands }) => {
      // One card per shape — a card holds one in-flight run (0014), and the
      // shapes under test are three different rows, not three runs on one card.
      const [deadTask, liveTask, noPidTask] = ["reap-dead", "reap-live", "reap-no-pid"].map((title) =>
        commands.createTask({ projectId: "proj", title, actor: AGENT }),
      );
      const dead = register(commands, deadTask, { pid: deadPid() });
      const live = register(commands, liveTask, { pid: process.pid });
      const noPid = register(commands, noPidTask, {});

      now = TS2;
      const first = commands.reapDeadSessions({ graceMs: 0 });
      assert.equal(first.scanned, 3);
      assert.deepEqual(first.reaped.map((row) => row.id), [dead.id]);
      assert.equal(first.reaped[0].status, "failed");
      const stateOf = (id) => commands.listSessions({ taskId: id }).map((row) => [row.id, row.status]);
      assert.deepEqual(stateOf(deadTask.id), [[dead.id, "failed"]]);
      assert.deepEqual(stateOf(liveTask.id), [[live.id, "running"]]);
      assert.deepEqual(stateOf(noPidTask.id), [[noPid.id, "running"]]);

      // The audit row is the ordinary close event, with `failed` as its status.
      const closed = commands.reapDeadSessions({ graceMs: 0 });
      assert.deepEqual(closed.reaped, [], "a second tick finds nothing");
    }, { clock: () => now });
  });

  it("leaves a dead row inside the grace window for a later tick", async () => {
    let now = TS;
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "grace", actor: AGENT });
      const session = register(commands, task, { pid: deadPid() });

      now = TS2; // one minute later
      assert.deepEqual(commands.reapDeadSessions({ graceMs: 120_000 }).reaped, []);
      assert.equal(commands.listSessions({ taskId: task.id })[0].status, "running");

      now = "2026-10-08T00:03:00.000Z"; // past the window
      assert.deepEqual(commands.reapDeadSessions({ graceMs: 120_000 }).reaped.map((row) => row.id), [session.id]);
    }, { clock: () => now });
  });

  it("treats a live pid with a mismatched start token as dead (pid reuse)", async () => {
    let now = TS;
    await board(({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "reuse", actor: AGENT });
      const session = register(commands, task, { pid: process.pid });
      // The row was written for a process whose token was `1`; the pid now
      // belongs to this (live) test process. A writer cannot produce that state
      // through `registerSession` — it re-reads the token — so the fixture sets
      // the recorded fact directly, which is the external reality it models.
      db.prepare("UPDATE agent_sessions SET meta_json = ? WHERE id = ?")
        .run(JSON.stringify({ pid_start: "1" }), session.id);

      now = TS2;
      const result = commands.reapDeadSessions({ graceMs: 0 });
      assert.deepEqual(result.reaped.map((row) => row.id), [session.id]);
      assert.equal(result.reaped[0].status, "failed");
    }, { clock: () => now });
  });

  it("degrades to pid-only when the token is missing", async () => {
    let now = TS;
    await board(({ db, commands }) => {
      // Two cards, one shape each — one in-flight run per card (0014).
      const deadTask = commands.createTask({ projectId: "proj", title: "tokenless-dead", actor: AGENT });
      const liveTask = commands.createTask({ projectId: "proj", title: "tokenless-live", actor: AGENT });
      const dead = register(commands, deadTask, { pid: deadPid() });
      const live = register(commands, liveTask, { pid: process.pid });
      // A row written before tokens existed records none.
      db.prepare("UPDATE agent_sessions SET meta_json = '{}' WHERE id = ?").run(live.id);
      // `dead` records no token either: the pid was gone at registration.
      assert.equal(commands.listSessions({ taskId: deadTask.id })[0].meta.pid_start, null);

      now = TS2;
      const result = commands.reapDeadSessions({ graceMs: 0 });
      assert.deepEqual(result.reaped.map((row) => row.id), [dead.id]);
      assert.equal(commands.listSessions({ taskId: liveTask.id })[0].status, "running");
    }, { clock: () => now });
  });

  it("writes one session_closed activity per reaped row and never revisits a closed one", async () => {
    let now = TS;
    await board(({ db, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "once", actor: AGENT });
      const session = register(commands, task, { pid: deadPid() });

      now = TS2;
      commands.reapDeadSessions({ graceMs: 0 });
      commands.reapDeadSessions({ graceMs: 0 });

      const rows = db
        .prepare("SELECT * FROM task_activities WHERE event = 'session_closed'")
        .all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actor_kind, "system");
      assert.equal(rows[0].actor_id, "Board");
      assert.deepEqual(JSON.parse(rows[0].changes_json), { sessionId: session.id, status: "failed" });
    }, { clock: () => now });
  });

  it("reaps running sessions on terminal cards (done/canceled) past grace even when pid is alive (TP-0806)", async () => {
    let now = TS;
    await board(({ db, commands }) => {
      const doneTask = commands.createTask({ projectId: "proj", title: "done-live-pid", acceptanceMode: "off", actor: AGENT });
      const canceledTask = commands.createTask({ projectId: "proj", title: "canceled-live-pid", actor: AGENT });
      const activeTask = commands.createTask({ projectId: "proj", title: "active-live-pid", actor: AGENT });
      const doneNoPidTask = commands.createTask({ projectId: "proj", title: "done-no-pid", acceptanceMode: "off", actor: AGENT });

      const doneSession = register(commands, doneTask, { pid: process.pid });
      const canceledSession = register(commands, canceledTask, { pid: process.pid });
      const activeSession = register(commands, activeTask, { pid: process.pid });
      const doneNoPidSession = register(commands, doneNoPidTask, {});

      // Walk cards through legal transitions (DB triggers enforce the state machine).
      for (const t of [doneTask, doneNoPidTask]) {
        commands.moveStatus({ id: t.id, to: "in_progress", actor: AGENT });
        commands.moveStatus({ id: t.id, to: "in_review", actor: HUMAN, noReport: true, reason: "test setup waiver" });
        commands.moveStatus({ id: t.id, to: "done", actor: HUMAN });
      }
      commands.moveStatus({ id: canceledTask.id, to: "canceled", actor: HUMAN });
      commands.moveStatus({ id: activeTask.id, to: "in_progress", actor: AGENT });

      // Inside grace window: terminal cards are not reaped prematurely.
      now = TS2; // 1 minute after TS
      const insideGrace = commands.reapDeadSessions({ graceMs: 120_000 });
      assert.deepEqual(insideGrace.reaped, [], "terminal cards inside grace wait for normal settle");

      // Past grace window: terminal cards are closed even though process.pid is alive (or pid is null).
      now = "2026-10-08T00:03:00.000Z";
      const pastGrace = commands.reapDeadSessions({ graceMs: 120_000 });
      assert.deepEqual(
        pastGrace.reaped.map((row) => [row.id, row.status]).sort((a, b) => a[0].localeCompare(b[0])),
        [
          [canceledSession.id, "closed"],
          [doneNoPidSession.id, "closed"],
          [doneSession.id, "closed"],
        ].sort((a, b) => a[0].localeCompare(b[0])),
      );
      assert.equal(
        commands.listSessions({ taskId: activeTask.id })[0].status,
        "running",
        "non-terminal card with live pid stays running",
      );
      assert.equal(commands.listSessions({ taskId: doneTask.id })[0].status, "closed");
      assert.equal(commands.listSessions({ taskId: canceledTask.id })[0].status, "closed");
      assert.equal(commands.listSessions({ taskId: doneNoPidTask.id })[0].status, "closed");
      assert.equal(activeSession.status, "running");
    }, { clock: () => now });
  });
});

describe("commands — the project surface", () => {
  it("creates, reads back and owns a README", async () => {
    await board(({ db, commands }) => {
      assert.equal(commands.getProject({ id: "proj" }).name, "Project");
      assert.deepEqual(commands.listProjects().map((p) => p.id), ["proj"]);
      commands.readmeSet({ id: "proj", readme: "# Architecture\n" });
      assert.equal(commands.readmeGet({ id: "proj" }), "# Architecture\n");
      assert.throws(() => commands.readmeGet({ id: "nope" }), (err) => err.code === "NOT_FOUND");
      const updated = commands.updateProject({ id: "proj", patch: { meta: { git: "x" } } });
      assert.deepEqual(updated.meta, { git: "x" });

      // A project write is an event too: the activity stream is a cursor over
      // this table, so a change with no row produces no frame.
      const rows = db
        .prepare("SELECT task_id, changes_json FROM task_activities WHERE event = 'project_updated' ORDER BY id")
        .all();
      assert.deepEqual(rows.map((row) => ({ task_id: row.task_id, changes: JSON.parse(row.changes_json) })), [
        { task_id: null, changes: { project: "proj", fields: ["readme"] } },
        { task_id: null, changes: { project: "proj", fields: ["meta"] } },
      ]);
    });
  });

  it("exposes no directory lookup: a project is not bound to a path", async () => {
    await board(({ commands }) => {
      assert.equal(Object.hasOwn(commands, "projectForPath"), false);
    });
  });

  it("reads a task by id or identifier, refusing an ambiguous identifier", async () => {
    await board(({ commands }) => {
      commands.createProject({ id: "oth", name: "Other", actor: HUMAN });
      const task = commands.createTask({ projectId: "proj", title: "one", identifier: "SHARED-0001", actor: AGENT });
      assert.equal(commands.getTask({ id: task.id }).id, task.id);
      assert.equal(commands.getTaskByIdentifier({ identifier: "SHARED-0001" }).id, task.id);

      commands.createTask({ projectId: "oth", title: "two", identifier: "SHARED-0001", actor: AGENT });
      assert.throws(() => commands.getTaskByIdentifier({ identifier: "SHARED-0001" }), (err) => {
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.match(err.message, /more than one project/);
        return true;
      });
    });
  });

  it("stamps project creation from the injected clock", async () => {
    await board(({ commands }) => {
      assert.equal(commands.getProject({ id: "proj" }).createdAt, TS2);
    }, { clock: () => TS2 });
  });
});

describe("commands/attachments — the write half of the attachment surface", () => {
  it("records the row and its audit entry from the injected clock", async () => {
    await board(({ repos, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "x", actor: AGENT });
      const { attachment } = commands.addAttachment({
        taskId: task.id,
        filename: "a.txt",
        contentType: "text/plain",
        size: 3,
        actor: AGENT,
      });
      assert.equal(attachment.createdAt, TS);
      assert.equal(attachment.kind, "attachment");
      assert.equal(attachment.size, 3);
      assert.deepEqual(
        repos.activities.list({ taskId: task.id }).map((row) => row.event).filter((e) => e.startsWith("attachment")),
        ["attachment_added"],
      );
      assert.throws(
        () => commands.addAttachment({ taskId: "nope", filename: "b.txt", actor: AGENT }),
        (err) => err.code === "NOT_FOUND",
      );
    }, { clock: () => TS });
  });

  it("stores the bytes and removes them, keeping the row and the disk in step", async () => {
    await board(({ repos, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "x", actor: AGENT });
      const { attachment } = commands.addAttachment({ taskId: task.id, filename: "a.txt", actor: AGENT });
      const path = join(makeTempDir("attach-"), attachment.id);

      commands.storeAttachmentContent({ attachment, path, body: Buffer.from("hey"), actor: AGENT });
      assert.equal(readFileSync(path, "utf8"), "hey");
      assert.equal(repos.attachments.get(attachment.id).size, 3);
      assert.deepEqual(
        repos.activities.list({ taskId: task.id }).map((row) => row.event).filter((e) => e.startsWith("attachment")),
        ["attachment_added", "attachment_updated"],
      );

      const stored = repos.attachments.get(attachment.id);
      commands.removeAttachment({ attachment: stored, path, actor: AGENT });
      assert.equal(repos.attachments.get(attachment.id), null);
      assert.equal(existsSync(path), false);
      assert.deepEqual(
        repos.activities.list({ taskId: task.id }).map((row) => row.event).filter((e) => e.startsWith("attachment")),
        ["attachment_added", "attachment_updated", "attachment_removed"],
      );
    });
  });
});

describe("commands/delivery-report — the one delivery-shaped insert", () => {
  it("threads seg/sessionId through (0035 removed the origin stamp)", async () => {
    await board(({ ctx, repos, commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "x", actor: AGENT });
      // `task_reports.author_id` references `actors(id)` (0020), so the author
      // is resolved the way every delivery path resolves it before preparing.
      const authorId = resolveActorId({ repos, now: TS }, { name: AGENT.id, actorKind: AGENT.kind });
      const prepared = normalizeReportCreate(
        { ...report(), author: { kind: AGENT.kind, id: authorId } },
        { taskRound: task.deliveryRound, now: TS },
      );

      const withSession = insertDeliveryReport(ctx, {
        taskId: task.id,
        prepared,
        seg: "s1",
        sessionId: "sess",
      });
      assert.equal(withSession.origin, undefined, "0035 removed the provenance field");
      assert.equal(withSession.taskId, task.id);
      assert.equal(withSession.seg, "s1");
      assert.equal(withSession.sessionId, "sess");

      // One report per (task, round), so the no-session half gets its own card.
      const other = commands.createTask({ projectId: "proj", title: "y", actor: AGENT });
      const bare = insertDeliveryReport(ctx, { taskId: other.id, prepared });
      assert.equal(bare.seg, null);
      assert.equal(bare.sessionId, null);
    });
  });
});

describe("commands/projects — ensure", () => {
  it("creates once, then returns the existing row untouched", async () => {
    await board(async ({ commands, repos }) => {
      const first = commands.ensureProject({ id: "ens", name: "Ensured", meta: { team: "panel" }, actor: HUMAN });
      assert.equal(first.created, true);
      assert.equal(first.project.name, "Ensured");
      assert.deepEqual(first.project.meta, { team: "panel" });

      // The second call is a read: a different name and meta are ignored.
      const second = commands.ensureProject({
        id: "ens",
        name: "Renamed",
        meta: { team: "other" },
        actor: HUMAN,
      });
      assert.equal(second.created, false);
      assert.equal(second.project.name, "Ensured");
      assert.deepEqual(second.project.meta, { team: "panel" });
      assert.equal(repos.projects.list().filter((p) => p.id === "ens").length, 1);
    });
  });
});

describe("commands — timestamps come from the context clock", () => {
  it("never reads the wall clock directly", async () => {
    let calls = 0;
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "one", actor: AGENT });
      const moved = commands.moveStatus({ id: task.id, to: "blocked", actor: AGENT });
      assert.equal(moved.blockedAt, TS);
      assert.equal(task.createdAt, TS);
      assert.ok(calls > 0, "the clock was consulted");
    }, { clock: () => {
      calls += 1;
      return TS;
    } });
  });
});

describe("commands/projects — no project-level acceptance (0002)", () => {
  it("ignores a stale acceptance field: the card states its own mode", async () => {
    await board(({ commands }) => {
      const project = commands.createProject({ id: "acc", name: "Acc", acceptance: "human", actor: HUMAN });
      assert.equal(project.acceptance, undefined);
      const card = commands.createTask({ projectId: "acc", title: "T", actor: AGENT });
      assert.equal(card.acceptanceMode, "auto");
    });
  });

  it("refuses a patch that only carries the stale acceptance field", async () => {
    await board(({ commands }) => {
      assert.throws(
        () => commands.updateProject({ id: "proj", patch: { acceptance: "off" }, actor: HUMAN }),
        (err) => err.code === "VALIDATION_FAILED",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// The delivery artifact contract: a report that cites a path must cite the
// commit it was made in. A path-only report can outlive the working tree (a
// concurrent stash, a reset), so the board refuses it before review.
// ---------------------------------------------------------------------------
describe("commands/delivery — a path anchor needs a commit anchor", () => {
  const pathOnly = () => ({
    conclusion: "done",
    acceptance: [{ text: "x", status: "met", note: "ran it (evidence[1])" }],
    evidence: [{ kind: "path", path: "src/core/a.mjs" }],
    author: AGENT,
  });
  const pathAndCommit = () => ({
    ...pathOnly(),
    evidence: [
      { kind: "commit", sha: "abc1234" },
      { kind: "path", path: "src/core/a.mjs" },
    ],
  });
  const commandOnly = () => ({
    conclusion: "done",
    acceptance: [{ text: "x", status: "met", note: "ran it (evidence[1])" }],
    evidence: [{ kind: "command", cmd: "node --test x", exit_code: 0 }],
    author: AGENT,
  });

  it("refuses a delivery that cites a path but names no commit", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "path-only", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      assert.throws(
        () => commands.deliver({ taskId: task.id, report: pathOnly(), actor: AGENT }),
        (err) => {
          assert.equal(err.code, "DELIVERY_NEEDS_COMMIT");
          assert.deepEqual(err.details.pathAnchors, ["src/core/a.mjs"]);
          return true;
        },
      );
      assert.equal(commands.getTask({ id: task.id }).status, "in_progress", "a refused delivery moves nothing");
      assert.equal(commands.listReports({ taskId: task.id }).length, 0, "and writes no report");
    });
  });

  it("accepts a path anchor once the report names a commit", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "with-commit", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      assert.equal(commands.deliver({ taskId: task.id, report: pathAndCommit(), actor: AGENT }).task.status, "in_review");
    });
  });

  it("accepts command-only evidence (nothing was claimed about the tree)", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "command-only", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      assert.equal(commands.deliver({ taskId: task.id, report: commandOnly(), actor: AGENT }).task.status, "in_review");
    });
  });

  it("does not accept a malformed sha as the commit anchor", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "bad-sha", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      assert.throws(
        () =>
          commands.deliver({
            taskId: task.id,
            report: {
              ...pathOnly(),
              evidence: [
                { kind: "commit", sha: "not-a-sha" },
                { kind: "path", path: "src/a.mjs" },
              ],
            },
            actor: AGENT,
          }),
        // normalizeReportCreate rejects the malformed anchor first, so the
        // delivery is refused as invalid content rather than as a missing
        // commit — either way it never reaches review.
        (err) => err.code === "REPORT_INVALID",
      );
    });
  });

  it("exempts a review card: its path anchors are places the reviewer read", async () => {
    await board(({ commands }) => {
      const original = commands.createTask({ projectId: "proj", title: "Original", actor: AGENT });
      commands.claim({ id: original.id, actor: AGENT });
      commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
      const review = commands.createTask({
        projectId: "proj",
        title: "Review",
        allowDup: true,
        reviewOf: original.identifier,
        reviewRound: original.deliveryRound,
        actor: AGENT,
      });
      commands.claim({ id: review.id, actor: AGENT });
      assert.equal(commands.deliver({ taskId: review.id, report: pathOnly(), actor: AGENT }).task.status, "in_review");
    });
  });

  it("guards the move path: a stored path-only report cannot reach in_review", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "written", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      commands.writeReport({ taskId: task.id, report: pathOnly(), actor: AGENT });
      assert.throws(
        () => commands.moveStatus({ id: task.id, to: "in_review", actor: AGENT }),
        (err) => err.code === "DELIVERY_NEEDS_COMMIT",
      );
      const preflight = commands.canMove({ taskId: task.id, to: "in_review" });
      assert.equal(preflight.ok, false);
      assert.equal(preflight.reason, "DELIVERY_NEEDS_COMMIT");
    });
  });

  it("leaves the waiver path alone (a waiver carries no evidence to inspect)", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "waived", actor: AGENT });
      commands.claim({ id: task.id, actor: AGENT });
      const moved = commands.moveStatus({
        id: task.id,
        to: "in_review",
        actor: AGENT,
        noReport: true,
        reason: "no report, by design",
      });
      assert.equal(moved.status, "in_review");
    });
  });
});

describe("commands/agent-sessions — telemetry (0013)", () => {
  const register = (commands, task, telemetry, extra = {}) => commands.registerSession({
    taskId: task.id,
    seg: "worker",
    owner: "linus",
    ownerKind: "claude",
    sessionId: "s-telemetry",
    ...(telemetry === undefined ? {} : { telemetry }),
    ...extra,
  });

  it("accepts the snake_case wire object and writes it flat", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "telemetry", actor: AGENT });
      const session = register(commands, task, {
        usage_session: "native-1",
        models: ["deepseek-flash", "gpt-4o-mini"],
        role_skill: "linus",
        role_skill_source: "host-inject",
        started_at: TS,
        active_ms: 60_000,
        last_turn_ms: 30_000,
        turns: 1,
      });
      assert.equal(session.usageSession, "native-1");
      assert.deepEqual(session.models, ["deepseek-flash", "gpt-4o-mini"]);
      assert.equal(session.model, "deepseek-flash", "the primary is the first of the set");
      assert.equal(session.roleSkill, "linus");
      assert.equal(session.roleSkillSource, "host-inject");
      assert.equal(session.activeMs, 60_000);
      assert.equal(session.lastTurnMs, 30_000);
      assert.equal(session.turns, 1);
    });
  });

  it("refuses a bad snapshot before writing anything", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "bad telemetry", actor: AGENT });
      assert.throws(
        () => register(commands, task, { role_skill_source: "pasted" }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "telemetry.role_skill_source",
      );
      assert.throws(
        () => register(commands, task, { active_ms: -1 }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "telemetry.active_ms",
      );
      assert.deepEqual(commands.listSessions({ taskId: task.id }), [], "a refused write stores no row");
    });
  });

  it("resets the counters when the native session changes, and merges within one", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "reset", actor: AGENT });
      register(commands, task, {
        usage_session: "native-1",
        role_skill: "linus",
        active_ms: 600_000,
        turns: 4,
      });
      const merged = register(commands, task, { last_turn_ms: 1_000 });
      assert.equal(merged.activeMs, 600_000, "same conversation merges");
      assert.equal(merged.turns, 4);
      const reset = register(commands, task, { usage_session: "native-2", started_at: TS2 });
      assert.equal(reset.usageSession, "native-2");
      assert.equal(reset.activeMs, null, "a new conversation starts its own counters");
      assert.equal(reset.turns, null);
      assert.equal(reset.roleSkill, "linus", "the lane's role skill is not a conversation counter");
    });
  });

  it("closes with a final snapshot and preserves the values when the reaper closes without one", async () => {
    let now = TS;
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "reaper telemetry", actor: AGENT });
      const session = register(commands, task, {
        usage_session: "native-1",
        active_ms: 60_000,
        turns: 1,
        started_at: TS,
      }, { pid: deadPid() });

      now = TS2;
      const reaped = commands.reapDeadSessions({ graceMs: 0 });
      assert.deepEqual(reaped.reaped.map((row) => row.id), [session.id]);
      const row = commands.listSessions({ taskId: task.id }).find((r) => r.id === session.id);
      assert.equal(row.status, "failed");
      assert.equal(row.activeMs, 60_000, "close is a merge: the reaper carries no payload and blanks nothing");
      assert.equal(row.usageSession, "native-1");

      // BM-08: a failed session cannot flip directly to closed without a new
      // running generation; re-registering starts generation 2 (keeping the
      // recorded telemetry) and its close merges the final snapshot.
      assert.throws(
        () => commands.closeSession({ sessionId: session.id, actor: AGENT }),
        (err) => err.code === "INVALID_TRANSITION",
      );
      const gen2 = register(commands, task, undefined, { pid: process.pid });
      assert.equal(gen2.dispatchGen, 2);
      const closed = commands.closeSession({
        sessionId: session.id,
        telemetry: { active_ms: 120_000, turns: 2, last_turn_ms: 60_000 },
        actor: AGENT,
      });
      assert.equal(closed.activeMs, 120_000);
      assert.equal(closed.turns, 2);
    }, { clock: () => now });
  });

  it("reapDeadSessions skips a row that closed or advanced generation before the reaper's CAS write", async () => {
    let now = TS;
    await board(({ db, commands, repos }) => {
      const task = commands.createTask({ projectId: "proj", title: "reaper race", actor: AGENT });
      const gen1 = register(commands, task, undefined, { pid: deadPid() });
      now = TS2;

      // Intercept listRunning to simulate a concurrent worker closing gen 1 and
      // starting gen 2 right after the reaper read the stale snapshot.
      const originalListRunning = repos.sessions.listRunning.bind(repos.sessions);
      repos.sessions.listRunning = () => {
        const snapshot = originalListRunning();
        commands.closeSession({ sessionId: gen1.id, status: "closed", actor: AGENT });
        register(commands, task, undefined, { pid: process.pid });
        return snapshot;
      };

      const result = commands.reapDeadSessions({ graceMs: 0 });
      assert.equal(result.scanned, 1);
      assert.deepEqual(result.reaped, [], "stale reaper must not kill generation 2");
      const live = db.prepare("SELECT status, dispatch_gen FROM agent_sessions WHERE id = ?").get(gen1.id);
      assert.deepEqual({ ...live }, { status: "running", dispatch_gen: 2 });
    }, { clock: () => now });
  });
});

describe("commands/agent-sessions — 7d summary aggregation (TP-0612)", () => {
  const NOW = "2026-12-08T12:00:00.000Z";
  const EXACT_7D_AGO = "2026-12-01T12:00:00.000Z";
  const ONE_MS_BEFORE_7D = "2026-12-01T11:59:59.999Z";
  const ONE_MS_AFTER_NOW = "2026-12-08T12:00:00.001Z";

  it("aggregates turns, outcomes, duration p50/p90, cost, last_active_at and running cards by role x owner_kind", async () => {
    let now = NOW;
    await board(({ commands }) => {
      // Create 10 cards for Linus@claude to pin exact nearest-rank p50 (rank 5) and p90 (rank 9).
      const durations = [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000];
      const outcomes = [
        "completed", "completed", "completed", "completed", "completed",
        "completed", "completed", "failed", "failed", "interrupted",
      ];
      for (let i = 0; i < 10; i += 1) {
        now = new Date(Date.parse("2026-12-02T00:00:00.000Z") + i * 3600_000).toISOString();
        const task = commands.createTask({ projectId: "proj", title: `linus-c-${i}`, actor: AGENT });
        const session = commands.registerSession({
          taskId: task.id,
          seg: "worker",
          owner: i === 0 ? "linus-worker" : "Linus",
          ownerKind: "claude",
          sessionId: `s-linus-c-${i}`,
          actor: AGENT,
        });
        commands.closeSession({
          sessionId: session.id,
          status: outcomes[i] === "failed" ? "failed" : "closed",
          meta: {
            role: "Linus",
            duration_ms: String(durations[i]),
            cost_usd: i % 2 === 0 ? "0.10" : "0.20",
            outcome: outcomes[i],
          },
          actor: AGENT,
        });
      }

      // Same role on a different owner_kind (codex): no cost_usd in meta, even if telemetry column carries cost_usd.
      now = "2026-12-05T10:00:00.000Z";
      const codexTask = commands.createTask({ projectId: "proj", title: "linus-codex", actor: AGENT });
      const codexSess = commands.registerSession({
        taskId: codexTask.id,
        seg: "worker",
        owner: "Linus",
        ownerKind: "codex",
        sessionId: "s-linus-codex",
        telemetry: { cost_usd: 9.99 },
        actor: AGENT,
      });
      commands.closeSession({
        sessionId: codexSess.id,
        meta: { role: "Linus", duration_ms: "4200", outcome: "completed" },
        actor: AGENT,
      });

      // Currently running card for Linus@claude (lowercase owner merges with Linus via case-insensitive role key).
      now = "2026-12-08T11:30:00.000Z";
      const runA = commands.createTask({ projectId: "proj", title: "Running A", actor: AGENT });
      commands.registerSession({
        taskId: runA.id,
        seg: "worker",
        owner: "linus",
        ownerKind: "claude",
        sessionId: "s-run-a",
        actor: AGENT,
      });
      now = "2026-12-08T11:45:00.000Z";
      const runB = commands.createTask({ projectId: "proj", title: "Running B", actor: AGENT });
      commands.registerSession({
        taskId: runB.id,
        seg: "worker",
        owner: "Linus",
        ownerKind: "claude",
        sessionId: "s-run-b",
        actor: AGENT,
      });

      // Another role with only a running session (0 settled turns -> null duration & null cost).
      now = "2026-12-08T11:50:00.000Z";
      const jobsRun = commands.createTask({ projectId: "proj", title: "Jobs live", actor: AGENT });
      commands.registerSession({
        taskId: jobsRun.id,
        seg: "worker",
        owner: "Jobs",
        ownerKind: "claude",
        sessionId: "s-jobs-run",
        actor: AGENT,
      });

      now = NOW;
      const summary = commands.summarizeSessions({ window: "7d" });
      assert.equal(summary.window, "7d");
      assert.equal(summary.since, EXACT_7D_AGO);
      assert.equal(summary.until, NOW);
      assert.equal(summary.entries.length, 3);

      // Sorted deterministically by LOWER(role) ASC, owner_kind ASC.
      assert.deepEqual(
        summary.entries.map((e) => `${e.role}@${e.ownerKind}`),
        ["Jobs@claude", "Linus@claude", "Linus@codex"],
      );

      const [jobsClaude, linusClaude, linusCodex] = summary.entries;
      assert.deepEqual(jobsClaude, {
        role: "Jobs",
        ownerKind: "claude",
        turns: 0,
        outcomes: { completed: 0, failed: 0, interrupted: 0 },
        durationMs: { p50: null, p90: null },
        costUsd: null,
        lastActiveAt: "2026-12-08T11:50:00.000Z",
        runningTasks: [
          {
            taskId: jobsRun.id,
            identifier: jobsRun.identifier,
            title: "Jobs live",
            sessionId: "s-jobs-run",
            seg: "worker",
            ts: "2026-12-08T11:50:00.000Z",
          },
        ],
      });

      assert.equal(linusClaude.turns, 10);
      assert.deepEqual(linusClaude.outcomes, { completed: 7, failed: 2, interrupted: 1 });
      assert.deepEqual(linusClaude.durationMs, { p50: 5000, p90: 9000 });
      assert.equal(linusClaude.costUsd, 1.5);
      assert.equal(linusClaude.lastActiveAt, "2026-12-08T11:45:00.000Z");
      assert.deepEqual(
        linusClaude.runningTasks.map((t) => t.identifier),
        [runB.identifier, runA.identifier],
        "running tasks are ordered newest first",
      );

      assert.equal(linusCodex.turns, 1);
      assert.deepEqual(linusCodex.outcomes, { completed: 1, failed: 0, interrupted: 0 });
      assert.deepEqual(linusCodex.durationMs, { p50: 4200, p90: 4200 });
      assert.equal(linusCodex.costUsd, null, "missing meta cost_usd must return null, never 0 or telemetry cost");
      assert.equal(linusCodex.lastActiveAt, "2026-12-05T10:00:00.000Z");
      assert.deepEqual(linusCodex.runningTasks, []);
    }, { clock: () => now });
  });

  it("enforces exact 7d window boundaries and tolerates legacy / malformed / re-registered rows", async () => {
    let now = ONE_MS_BEFORE_7D;
    await board(({ commands }) => {
      // 1ms before window start -> excluded
      const oldTask = commands.createTask({ projectId: "proj", title: "too old", actor: AGENT });
      const oldSess = commands.registerSession({
        taskId: oldTask.id, seg: "worker", owner: "Turing", ownerKind: "claude", sessionId: "s-old", actor: AGENT,
      });
      commands.closeSession({
        sessionId: oldSess.id,
        meta: { role: "Turing", duration_ms: "99999", cost_usd: "5.00", outcome: "completed" },
        actor: AGENT,
      });

      // Exactly at window start (7d ago to the ms) -> included
      now = EXACT_7D_AGO;
      const edgeTask = commands.createTask({ projectId: "proj", title: "at start edge", actor: AGENT });
      const edgeSess = commands.registerSession({
        taskId: edgeTask.id, seg: "worker", owner: "Turing", ownerKind: "claude", sessionId: "s-edge", actor: AGENT,
      });
      commands.closeSession({
        sessionId: edgeSess.id,
        meta: { role: "Turing", duration_ms: "1500", cost_usd: "0", outcome: "completed" },
        actor: AGENT,
      });

      // Legacy row inside 7d (no analytics keys) + malformed non-numeric cost/duration -> null, never 0
      now = "2026-12-06T00:00:00.000Z";
      const legacyTask = commands.createTask({ projectId: "proj", title: "legacy", actor: AGENT });
      const legacySess = commands.registerSession({
        taskId: legacyTask.id, seg: "worker", owner: "Worker", ownerKind: "pi", sessionId: "s-legacy", actor: AGENT,
      });
      commands.closeSession({
        sessionId: legacySess.id,
        meta: { cost_usd: "not-a-number", duration_ms: "bad" },
        actor: AGENT,
      });

      // Re-registered running row that previously closed with stale analytics -> running row must not count as settled
      now = "2026-12-07T00:00:00.000Z";
      const reregTask = commands.createTask({ projectId: "proj", title: "rereg", actor: AGENT });
      const reregSess = commands.registerSession({
        taskId: reregTask.id, seg: "worker", owner: "Reviewer", ownerKind: "claude", sessionId: "s-rereg", actor: AGENT,
      });
      commands.closeSession({
        sessionId: reregSess.id,
        meta: { role: "Reviewer", duration_ms: "8000", cost_usd: "0.75", outcome: "completed" },
        actor: AGENT,
      });
      now = "2026-12-08T10:00:00.000Z";
      commands.registerSession({
        taskId: reregTask.id, seg: "worker", owner: "Reviewer", ownerKind: "claude", sessionId: "s-rereg", actor: AGENT,
      });

      // 1ms after `until` -> excluded
      now = ONE_MS_AFTER_NOW;
      const futureTask = commands.createTask({ projectId: "proj", title: "future", actor: AGENT });
      const futureSess = commands.registerSession({
        taskId: futureTask.id, seg: "worker", owner: "Turing", ownerKind: "claude", sessionId: "s-future", actor: AGENT,
      });
      commands.closeSession({
        sessionId: futureSess.id,
        meta: { role: "Turing", duration_ms: "7777", cost_usd: "9.00", outcome: "failed" },
        actor: AGENT,
      });

      now = NOW;
      const summary = commands.summarizeSessions();
      const byKey = new Map(summary.entries.map((e) => [`${e.role}@${e.ownerKind}`, e]));

      // Turing: only the exact-7d-ago row counted; explicit cost "0" stays 0 (distinguishable from missing null).
      const turing = byKey.get("Turing@claude");
      assert.equal(turing.turns, 1);
      assert.deepEqual(turing.outcomes, { completed: 1, failed: 0, interrupted: 0 });
      assert.deepEqual(turing.durationMs, { p50: 1500, p90: 1500 });
      assert.equal(turing.costUsd, 0, "explicit numeric 0 cost is preserved as 0");
      assert.equal(turing.lastActiveAt, EXACT_7D_AGO);

      // Worker@pi: malformed strings yield null (not 0) for both cost and duration.
      const worker = byKey.get("Worker@pi");
      assert.equal(worker.turns, 0);
      assert.deepEqual(worker.durationMs, { p50: null, p90: null });
      assert.equal(worker.costUsd, null);

      // Reviewer@claude: currently running, stale round-1 meta does not inflate settled turns/cost.
      const reviewer = byKey.get("Reviewer@claude");
      assert.equal(reviewer.turns, 0);
      assert.deepEqual(reviewer.durationMs, { p50: null, p90: null });
      assert.equal(reviewer.costUsd, null);
      assert.equal(reviewer.runningTasks.length, 1);
      assert.equal(reviewer.runningTasks[0].identifier, reregTask.identifier);
    }, { clock: () => now });
  });

  it("refuses any window other than 7d", async () => {
    await board(({ commands }) => {
      assert.throws(
        () => commands.summarizeSessions({ window: "30d" }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "window",
      );
    });
  });
});

describe("commands — project lifecycle status & claim gate (TP-0852)", () => {
  it("supports active/paused/archived transitions, archived_at sync, idempotent updates, status filtering, and audit events", async () => {
    let now = TS;
    await board(({ commands, repos }) => {
      const p1 = commands.createProject({ id: "p1", name: "Alpha", actor: HUMAN });
      assert.equal(p1.status, "active");
      assert.equal(p1.archivedAt, null);

      // Pause
      now = TS2;
      const paused = commands.updateProject({ id: "p1", patch: { status: "paused" }, actor: HUMAN });
      assert.equal(paused.status, "paused");
      assert.equal(paused.archivedAt, null);

      // Idempotent pause
      const pausedAgain = commands.updateProject({ id: "p1", patch: { status: "paused" }, actor: HUMAN });
      assert.equal(pausedAgain.status, "paused");

      // Archive sets archived_at and preserves it on repeated archive
      const archTime = "2026-10-08T00:05:00.000Z";
      now = archTime;
      const archived = commands.updateProject({ id: "p1", patch: { status: "archived" }, actor: HUMAN });
      assert.equal(archived.status, "archived");
      assert.equal(archived.archivedAt, archTime);

      now = "2026-10-08T00:10:00.000Z";
      const archivedAgain = commands.updateProject({ id: "p1", patch: { status: "archived" }, actor: HUMAN });
      assert.equal(archivedAgain.archivedAt, archTime, "repeated archive preserves original archived_at");

      // List filters: default excludes archived, includeArchived includes all, status filters explicitly
      commands.createProject({ id: "p2", name: "Beta", actor: HUMAN });
      commands.updateProject({ id: "p2", patch: { status: "paused" }, actor: HUMAN });
      commands.createProject({ id: "p3", name: "Gamma", actor: HUMAN });

      assert.deepEqual(commands.listProjects().map((p) => p.id).sort(), ["p2", "p3", "proj"]);
      assert.deepEqual(commands.listProjects({ includeArchived: true }).map((p) => p.id).sort(), ["p1", "p2", "p3", "proj"]);
      assert.deepEqual(commands.listProjects({ status: "active" }).map((p) => p.id).sort(), ["p3", "proj"]);
      assert.deepEqual(commands.listProjects({ status: "paused" }).map((p) => p.id), ["p2"]);
      assert.deepEqual(commands.listProjects({ status: "archived" }).map((p) => p.id), ["p1"]);
      assert.deepEqual(commands.listProjects({ status: ["active", "archived"] }).map((p) => p.id).sort(), ["p1", "p3", "proj"]);

      // Invalid status refused
      assert.throws(
        () => commands.updateProject({ id: "p1", patch: { status: "unknown" }, actor: HUMAN }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "status",
      );
      assert.throws(
        () => commands.listProjects({ status: "unknown" }),
        (err) => err.code === "VALIDATION_FAILED" && err.details.field === "status",
      );

      // Resume clears archived_at and writes project_updated activity with from/to
      const resumed = commands.updateProject({ id: "p1", patch: { status: "active" }, actor: HUMAN });
      assert.equal(resumed.status, "active");
      assert.equal(resumed.archivedAt, null);

      const updates = repos.activities
        .list({ limit: 50 })
        .filter((a) => a.event === "project_updated" && a.changes?.project === "p1");
      const last = updates.at(-1);
      assert.deepEqual(last.changes.fields, ["status"]);
      assert.equal(last.changes.from, "archived");
      assert.equal(last.changes.to, "active");
    }, { clock: () => now });
  });

  it("blocks claim, stale re-claim, todo->in_progress move, and candidates on paused/archived projects while keeping all other operations open", async () => {
    let now = TS;
    await board(({ commands }) => {
      commands.createProject({ id: "act", name: "Active", actor: HUMAN });
      commands.createProject({ id: "pau", name: "Paused", actor: HUMAN });
      commands.createProject({ id: "arc", name: "Archived", actor: HUMAN });

      const activeTask = commands.createTask({ projectId: "act", title: "Act todo", assignee: "linus", allowDup: true, actor: HUMAN });
      const pausedTodo = commands.createTask({ projectId: "pau", title: "Pau todo", assignee: "linus", allowDup: true, actor: HUMAN });
      const pausedInProg = commands.createTask({ projectId: "pau", title: "Pau prog", assignee: "linus", allowDup: true, actor: HUMAN });
      const archivedTodo = commands.createTask({ projectId: "arc", title: "Arc todo", assignee: "linus", allowDup: true, actor: HUMAN });

      // Claim pausedInProg while project is still active
      commands.claim({ id: pausedInProg.id, actor: AGENT });

      // Now pause & archive the projects
      commands.updateProject({ id: "pau", patch: { status: "paused" }, actor: HUMAN });
      commands.updateProject({ id: "arc", patch: { status: "archived" }, actor: HUMAN });

      // 1. Direct claim refused with 409 PROJECT_NOT_ACTIVE
      assert.throws(
        () => commands.claim({ id: pausedTodo.id, actor: AGENT }),
        (err) => err.code === "PROJECT_NOT_ACTIVE" && err.http === 409 && err.details.projectStatus === "paused",
      );
      assert.throws(
        () => commands.claim({ id: archivedTodo.id, actor: AGENT }),
        (err) => err.code === "PROJECT_NOT_ACTIVE" && err.http === 409 && err.details.projectStatus === "archived",
      );

      // 2. todo -> in_progress move refused with 409 PROJECT_NOT_ACTIVE, and canMove reports it
      assert.throws(
        () => commands.moveStatus({ id: pausedTodo.id, to: "in_progress", actor: AGENT }),
        (err) => err.code === "PROJECT_NOT_ACTIVE",
      );
      const check = commands.canMove({ taskId: pausedTodo.id, to: "in_progress" });
      assert.equal(check.ok, false);
      assert.equal(check.reason, "PROJECT_NOT_ACTIVE");

      // 3. Stale re-claim refused after > 30 min heartbeat age
      now = "2026-10-08T01:00:00.000Z";
      assert.throws(
        () => commands.claim({ id: pausedInProg.id, actor: AGENT }),
        (err) => err.code === "PROJECT_NOT_ACTIVE",
      );

      // 4. Candidates excludes paused/archived projects (ready, unassigned, and stale)
      const candidates = commands.listCandidates({ assignee: "linus", stale: true, includeUnassigned: true });
      assert.deepEqual(candidates.map((c) => c.identifier), [activeTask.identifier]);

      // 5. All other operations remain unaffected on paused & archived projects:
      //    create task, edit task, comment, heartbeat, deliver, accept, reopen
      const createdInArchived = commands.createTask({ projectId: "arc", title: "Created while archived", actor: HUMAN });
      assert.equal(createdInArchived.status, "todo");

      const edited = commands.updateTask({ id: pausedTodo.id, patch: { title: "Renamed while paused" }, actor: HUMAN });
      assert.equal(edited.title, "Renamed while paused");

      const comment = commands.addComment({ taskId: pausedTodo.id, kind: "note", body: "still works", actor: HUMAN });
      assert.equal(comment.body, "still works");

      const pulsed = commands.heartbeat({ id: pausedInProg.id, actor: AGENT });
      assert.equal(pulsed.heartbeatAt, now);

      const delivered = commands.deliver({
        taskId: pausedInProg.id,
        report: {
          conclusion: "Finished work while project paused",
          acceptance: [{ text: "works", status: "met", note: "verified (evidence[1])" }],
          evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
        },
        actor: AGENT,
      });
      assert.equal(delivered.task.status, "in_review");

      // Rework (in_review -> in_progress) works while paused
      const reworked = commands.moveStatus({ id: pausedInProg.id, to: "in_progress", actor: HUMAN });
      assert.equal(reworked.status, "in_progress");

      // Deliver again & accept (off mode) & reopen
      commands.updateTask({ id: pausedInProg.id, acceptanceMode: "off", reason: "test acceptance in paused project", actor: HUMAN });
      commands.deliver({
        taskId: pausedInProg.id,
        report: {
          conclusion: "Second round done",
          acceptance: [{ text: "works", status: "met", note: "verified (evidence[1])" }],
          evidence: [{ kind: "command", cmd: "node --test", exit_code: 0 }],
        },
        actor: AGENT,
      });
      const done = commands.moveStatus({ id: pausedInProg.id, to: "done", actor: HUMAN });
      assert.equal(done.status, "done");

      const reopened = commands.reopenStatus({ id: pausedInProg.id, reason: "reopening in paused project", actor: HUMAN });
      assert.equal(reopened.status, "todo");

      // 6. Resuming project re-enables candidates and claiming
      commands.updateProject({ id: "pau", patch: { status: "active" }, actor: HUMAN });
      const resumedCandidates = commands.listCandidates({ assignee: "linus" });
      assert.ok(resumedCandidates.some((c) => c.identifier === pausedTodo.identifier));
      const claimed = commands.claim({ id: pausedTodo.id, actor: AGENT });
      assert.equal(claimed.task.status, "in_progress");
    }, { clock: () => now });
  });
});
