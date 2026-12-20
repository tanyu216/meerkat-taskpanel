/**
 * `lib/waiting-queue.js` — B27's projection (R12x).
 *
 * The queue is a derivation like B26's feed, and the whole of it is one pure
 * module, so its three rules can be asserted here without a browser: the order
 * (oldest first), the instant a row carries, and the two-value reason attribute.
 * The render — the row's fields (act and preview included), the stamp stated
 * twice, the opener — is measured live in `web/scripts/dom-smoke.mjs`.
 *
 * Authority: `design/BLOCKS.md` B27, `design/DESIGN.md` §30.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AWAITING_CATEGORIES,
  WAITING_REASON_KINDS,
  actionKeyOf,
  annotateProject,
  firstSentence,
  isBlockedDecision,
  openKeyOf,
  payloadCommentOf,
  projectPulse,
  pulseTotalsOf,
  reasonKeyOf,
  reasonKindOf,
  sinceOf,
  waitAgeOf,
  waitingCountsByProject,
  waitingRow,
  waitingRows,
  waitingSummaryOf,
  waitingWatchlistOf,
} from "../../web/src/lib/waiting-queue.js";
import { firstSentence as domainFirstSentence, payloadOf } from "../../src/core/domain/awaiting.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A fixed "now" so the ladder is asserted, not the clock. */
const NOW = Date.parse("2026-10-13T09:51:00Z");
const at = (minutes) => new Date(NOW - minutes * MINUTE).toISOString();

/** One awaiting card, with the fields the wire carries. */
function card(id, identifier, overrides = {}) {
  return {
    id,
    identifier,
    title: `Task ${identifier}`,
    status: "awaiting",
    awaiting_reason: "E1",
    assignee: { id: "a1", display_name: "linus", kind: "agent" },
    updated_at: at(60),
    ...overrides,
  };
}

describe("B27 · the reason is a two-value attribute", () => {
  it("maps every awaiting category the core writes onto `question`", () => {
    for (const category of AWAITING_CATEGORIES) {
      assert.equal(reasonKindOf(card("1", "TD-1", { awaiting_reason: category })), "question", category);
      assert.equal(reasonKeyOf("question"), "waiting.reason.question");
    }
  });

  it("reads a card that says `blocked` as blocked, and anything else as a question", () => {
    assert.equal(reasonKindOf(card("1", "TD-1", { awaiting_reason: "blocked" })), "blocked");
    assert.equal(reasonKeyOf("blocked"), "waiting.reason.blocked");
    assert.equal(reasonKindOf(card("1", "TD-1", { awaiting_reason: null })), "question");
    assert.equal(reasonKindOf(card("1", "TD-1", { awaiting_reason: "nonsense" })), "question");
    assert.equal(reasonKindOf(undefined), "question");
    assert.equal(reasonKeyOf("nonsense"), "waiting.reason.question");
    // M6 adds `acceptance`: the third thing that can be on a human's side.
    assert.deepEqual([...WAITING_REASON_KINDS], ["question", "blocked", "acceptance"]);
    assert.equal(reasonKeyOf("acceptance"), "waiting.reason.acceptance");
  });
});

describe("R4 · a blocked decision is a waiting row", () => {
  const held = () =>
    card("1", "TD-1", {
      status: "blocked",
      awaiting_reason: null,
      blocked_reason: "decision",
      updated_at: at(120),
    });

  it("maps a blocked decision card to the blocked reason", () => {
    assert.equal(isBlockedDecision(held()), true);
    assert.equal(reasonKindOf(held()), "blocked");
    assert.equal(reasonKeyOf("blocked"), "waiting.reason.blocked");
    assert.equal(actionKeyOf("blocked"), "waiting.action.blocked");
    assert.equal(openKeyOf("blocked"), "waiting.open.unblock");
  });

  it("does not map a resource block", () => {
    const resource = card("2", "TD-2", {
      status: "blocked",
      awaiting_reason: null,
      blocked_reason: "resource",
    });
    assert.equal(isBlockedDecision(resource), false);
    assert.equal(reasonKindOf(resource), "question");
  });

  it("projects the hold question as the row's ask", () => {
    const payload = {
      kind: "question",
      body: "Decide: narrow the baseline, take the work as-is, or cancel.",
      created_at: at(120),
    };
    const [row] = waitingRows([held()], { 1: payload }, NOW);
    assert.equal(row.reasonKind, "blocked");
    assert.equal(row.tab, "activity");
    assert.equal(row.preview, firstSentence(payload.body));
    assert.equal(row.since, payload.created_at);
  });
});

describe("B27 · the instant a row carries", () => {
  it("prefers the triggering comment's own stamp and falls back to the card's", () => {
    const task = card("1", "TD-1", { updated_at: at(600) });
    assert.equal(sinceOf(task, { created_at: at(30) }), at(30));
    assert.equal(sinceOf(task, null), at(600));
    assert.equal(sinceOf({}, null), "");
  });

  it("prints that instant on B26's ladder, never reading as zero", () => {
    const rows = waitingRows([card("1", "TD-1")], { 1: { created_at: at(9) } }, NOW);
    assert.equal(rows[0].stamp.key, "time.minutesAgo");
    assert.equal(rows[0].stamp.arg, 9);
    const hourly = waitingRows([card("2", "TD-2")], { 2: { created_at: at(3 * 60) } }, NOW);
    assert.equal(hourly[0].stamp.key, "time.hoursAgo");
    const daily = waitingRows([card("3", "TD-3")], { 3: { created_at: at(72 * 60) } }, NOW);
    assert.equal(daily[0].stamp.key, "time.daysAgo");
    const fresh = waitingRows([card("4", "TD-4")], { 4: { created_at: at(0) } }, NOW);
    assert.equal(fresh[0].stamp.arg, 1, "a just-now stamp is one minute, not zero");
    assert.match(fresh[0].stamp.absolute, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});

describe("B27 · the queue", () => {
  it("runs oldest first, so the top row has waited longest", () => {
    const rows = waitingRows(
      [card("a", "TD-1", { updated_at: at(10) }), card("b", "TD-2", { updated_at: at(5 * 24 * 60) }), card("c", "TD-3", { updated_at: at(60 * 24) })],
      {},
      NOW,
    );
    assert.deepEqual(rows.map((row) => row.id), ["b", "c", "a"]);
    assert.deepEqual(
      rows.map((row) => row.since),
      [at(5 * 24 * 60), at(60 * 24), at(10)],
    );
  });

  it("orders by the triggering comment when there is one, not by the card's own change", () => {
    const tasks = [card("a", "TD-1", { updated_at: at(10) }), card("b", "TD-2", { updated_at: at(20) })];
    // TD-1's card changed most recently, but its question was asked longest ago.
    const rows = waitingRows(tasks, { a: { created_at: at(600) }, b: { created_at: at(30) } }, NOW);
    assert.deepEqual(rows.map((row) => row.id), ["a", "b"]);
  });

  it("projects the fields a row owes, with the identifier capped at ten characters", () => {
    const [row] = waitingRows([card("1", "INVENTORY-0042", { title: "Long id" })], {}, NOW);
    assert.equal(row.identifier, "INVENTORY-0042", "the row keeps the whole value for its `title`");
    assert.equal(row.display, "INVENTORY-…", "the cell is the capped value");
    assert.equal(row.title, "Long id");
    assert.equal(row.actor, "linus");
    assert.equal(row.actorKind, "agent");
    assert.equal(row.reasonKind, "question");
    assert.equal(row.reasonKey, "waiting.reason.question");
  });

  it("keeps a short identifier verbatim and survives an empty queue", () => {
    const [row] = waitingRows([card("1", "TD-1")], {}, NOW);
    assert.equal(row.display, "TD-1");
    // Nine characters is *inside* the ten-character cap (it was above the old
    // eight): the row shows the id whole, with no ellipsis.
    const [nine] = waitingRows([card("2", "PROJ-0007")], {}, NOW);
    assert.equal(nine.display, "PROJ-0007");
    assert.deepEqual(waitingRows([], {}, NOW), []);
    assert.deepEqual(waitingRows(undefined, {}, NOW), []);
  });

  it("states the actor as the agent the card is parked on", () => {
    const [row] = waitingRows([card("1", "TD-1", { assignee: { display_name: "jobs", kind: "agent" } })], {}, NOW);
    assert.equal(row.actor, "jobs");
    assert.equal(waitingRow(card("2", "TD-2", { assignee: null })).actor, "");
  });
});

describe("TP-0019 · a row states the action and the ask", () => {
  it("names the human's act, and the opener's accessible name, for every kind", () => {
    assert.equal(actionKeyOf("question"), "waiting.action.question");
    assert.equal(actionKeyOf("blocked"), "waiting.action.blocked");
    assert.equal(actionKeyOf("acceptance"), "waiting.action.acceptance");
    assert.equal(actionKeyOf("nonsense"), "waiting.action.question");
    assert.equal(openKeyOf("question"), "waiting.open.answer");
    assert.equal(openKeyOf("blocked"), "waiting.open.unblock");
    assert.equal(openKeyOf("acceptance"), "waiting.open.accept");

    const [question] = waitingRows([card("1", "TD-1")], {}, NOW);
    assert.equal(question.actionKey, "waiting.action.question");
    assert.equal(question.openKey, "waiting.open.answer");
  });

  it("previews the triggering question's first sentence from the payload already read", () => {
    const payload = { body: "First one. Second one.", created_at: at(30) };
    const [row] = waitingRows([card("1", "TD-1")], { 1: payload }, NOW);
    assert.equal(row.preview, "First one.");
    assert.equal(row.previewKey, null);
    // Nothing has been read yet: the preview invents no sentence.
    const [bare] = waitingRows([card("2", "TD-2")], {}, NOW);
    assert.equal(bare.preview, "");
  });

  it("states an action and a preview for a blocked row too", () => {
    const [row] = waitingRows(
      [card("1", "TD-1", { awaiting_reason: "blocked" })],
      { 1: { body: "unblock me. later" } },
      NOW,
    );
    assert.equal(row.reasonKind, "blocked");
    assert.equal(row.actionKey, "waiting.action.blocked");
    assert.equal(row.openKey, "waiting.open.unblock");
    assert.equal(row.preview, "unblock me.");
  });

  it("composes an acceptance preview from delivery_round and the acceptance count", () => {
    const task = {
      id: "1",
      identifier: "TD-1",
      title: "Delivered 1",
      status: "in_review",
      delivery_round: 2,
      // TP-0475 — a list row carries the count, not the baseline itself.
      acceptance_count: 3,
      parent_id: null,
      review_of_id: null,
      review_round: null,
      status_changed_at: at(30),
      updated_at: at(30),
      acceptance_mode: "human",
      assignee: { id: "a1", display_name: "linus", kind: "agent" },
    };
    const [row] = acceptanceRowsFrom([task], NOW);
    assert.equal(row.actionKey, "waiting.action.acceptance");
    assert.equal(row.openKey, "waiting.open.accept");
    assert.equal(row.preview, "");
    assert.equal(row.previewKey, "waiting.preview.acceptance");
    assert.equal(row.previewRound, 2);
    assert.equal(row.previewCount, 3);
  });

  it("keeps firstSentence in step with the domain's copy", () => {
    const bodies = [
      "第一句。第二句",
      "First one. Second one",
      "Really? Yes",
      "等等！后面",
      "line one\nline two",
      "no punctuation at all",
      "  padded.  more  ",
      "",
      null,
    ];
    for (const body of bodies) {
      assert.equal(firstSentence(body), domainFirstSentence(body), JSON.stringify(body));
    }
  });
});

describe("M6 · acceptance waiting (who still owes an acceptance)", () => {
  /**
   * A top-level delivered card, with the wire fields the filter reads.
   *
   * `acceptance_ready` is the **board's** answer (TP-0242); the default here is
   * a round the board has cleared, and a case that cares sets it explicitly.
   */
  function delivered(id, overrides = {}) {
    return {
      id,
      identifier: `TD-${id}`,
      title: `Delivered ${id}`,
      status: "in_review",
      delivery_round: 1,
      parent_id: null,
      review_of_id: null,
      review_round: null,
      status_changed_at: at(30),
      updated_at: at(30),
      // 0038 — only a `human` card waits for a person.
      acceptance_mode: "human",
      acceptance_ready: true,
      assignee: { id: "a1", display_name: "linus", kind: "agent" },
      ...overrides,
    };
  }

  const waitIds = (tasks) => {
    // Imported lazily through the same module the view uses.
    return acceptanceWaitingTasksFor(tasks).map((task) => task.id);
  };

  it("lists only a human-accepted delivered card the board marks ready", () => {
    assert.deepEqual(waitIds([delivered("1")]), ["1"]);
    assert.deepEqual(waitIds([delivered("2", { acceptance_ready: false })]), [], "not ready is not this human's");
    assert.deepEqual(waitIds([delivered("3", { acceptance_mode: "auto" })]), [], "auto never waits for a person");
    assert.deepEqual(waitIds([delivered("4", { acceptance_mode: "off" })]), []);
  });

  it("reads the field instead of re-deriving it from the review cards", () => {
    // The two states the old client twin got wrong (TP-0242): the loop has not
    // created the review card yet, and the review was canceled. Both leave an
    // empty or terminal review set, which `every()` read as "ready"; the board
    // says false and the client must not second-guess it.
    const original = delivered("1", { acceptance_ready: false });
    const review = delivered("2", {
      review_of_id: original.id,
      review_round: 1,
      status: "in_review",
      acceptance_mode: "off",
      acceptance_ready: false,
      identifier: "TD-R2",
    });
    assert.deepEqual(waitIds([original, review]), [], "an open review, and the field, both say not yet");
    review.status = "canceled";
    assert.deepEqual(waitIds([original, review]), [], "a canceled review is still not an approval");
    original.acceptance_ready = true;
    assert.deepEqual(waitIds([original, review]), ["1"], "only the board's word releases the card");
  });

  it("does not list a card the board did not mark ready outside in_review", () => {
    for (const status of ["todo", "blocked", "awaiting", "in_progress", "done", "canceled"]) {
      assert.deepEqual(waitIds([delivered("1", { status, acceptance_ready: false })]), [], status);
    }
  });

  it("turns an already-narrowed acceptance set into rows without re-deriving it", () => {
    // The view narrows the *result* of `acceptanceWaitingTasks` by assignee, so
    // the mapper must take the derived set as-is rather than re-run the filter
    // on the narrowed list.
    const derived = acceptanceWaitingTasksFor([delivered("1", { status_changed_at: at(10) })]);
    const rows = acceptanceRowsFrom(derived, NOW);
    assert.deepEqual(rows.map((row) => row.identifier), ["TD-1"]);
    assert.equal(rows[0].reasonKind, "acceptance");
    assert.equal(rows[0].stamp.key, "time.minutesAgo");
    assert.deepEqual(acceptanceRowsFrom([], NOW), []);
  });

  it("orders acceptance rows with awaiting rows, oldest first", () => {
    const awaiting = waitingRows(
      [
        {
          id: "a",
          identifier: "TD-A",
          title: "A question",
          status: "awaiting",
          awaiting_reason: "E1",
          assignee: { id: "a1", display_name: "linus", kind: "agent" },
          updated_at: at(120),
        },
      ],
      {},
      NOW,
    );
    const acceptance = acceptanceRows([delivered("1", { status_changed_at: at(10) })], NOW);
    const merged = mergeWaitingRows(awaiting, acceptance);
    assert.deepEqual(merged.map((row) => row.identifier), ["TD-A", "TD-1"]);
    assert.equal(merged[0].kind, "question");
    assert.equal(merged[1].kind, "acceptance");
    assert.equal(merged[1].reasonKind, "acceptance");
    assert.equal(merged[1].stamp.key, "time.minutesAgo");
  });
});

describe("B27 · a row names the drawer tab its reason opens", () => {
  /** A delivered card, as the wire states one whose acceptance is a human's. */
  function delivered(overrides = {}) {
    return {
      id: "1",
      identifier: "TD-1",
      title: "Delivered",
      status: "in_review",
      delivery_round: 1,
      parent_id: null,
      review_of_id: null,
      review_round: null,
      status_changed_at: at(30),
      updated_at: at(30),
      acceptance_mode: "human",
      assignee: { id: "a1", display_name: "linus", kind: "agent" },
      ...overrides,
    };
  }

  it("sends a question or a blocked row to Activity and an acceptance row to Acceptance", () => {
    assert.equal(waitingRow(card("1", "TD-1")).tab, "activity");
    assert.equal(waitingRow(card("2", "TD-2", { awaiting_reason: "blocked" })).tab, "activity");
    assert.equal(acceptanceRow(delivered()).tab, "acceptance");
  });

  it("carries the tab through the merged queue", () => {
    const awaiting = waitingRows([card("1", "TD-1")], {}, NOW);
    const acceptance = acceptanceRowsFrom([delivered({ id: "2", identifier: "TD-2" })], NOW);
    assert.deepEqual(
      mergeWaitingRows(awaiting, acceptance).map((row) => [row.reasonKind, row.tab]),
      [
        ["question", "activity"],
        ["acceptance", "acceptance"],
      ],
    );
  });
});

describe("0034 · the payload comment is the question", () => {
  const wire = (id, kind, author_kind) => ({ id, kind, author_kind, body: id, created_at: at(0) });

  it("prefers the newest question, then the newest human comment", () => {
    const trail = [
      wire("h1", "decision", "human"),
      wire("a2", "note", "agent"),
      wire("q3", "question", "agent"),
      wire("a4", "progress", "agent"),
    ];
    assert.equal(payloadCommentOf(trail).id, "q3");
    assert.equal(payloadCommentOf([wire("a1", "note", "agent"), wire("h2", "note", "human")]).id, "h2");
    assert.equal(payloadCommentOf([]), null);
  });

  it("agrees with `domain/awaiting.mjs#payloadOf` on the same trails", () => {
    const trails = [
      [wire("h1", "decision", "human")],
      [wire("a1", "note", "agent"), wire("h2", "note", "human")],
      [wire("h1", "decision", "human"), wire("q2", "question", "agent")],
      [wire("q1", "question", "agent"), wire("h2", "note", "human")],
      [wire("a1", "note", "agent")],
      [],
    ];
    for (const trail of trails) {
      const domain = trail.map((comment) => ({
        id: comment.id,
        kind: comment.kind,
        authorKind: comment.author_kind,
      }));
      assert.equal(
        payloadCommentOf(trail)?.id ?? null,
        payloadOf({ comments: domain })?.id ?? null,
        JSON.stringify(trail),
      );
    }
  });
});

// The import is at the bottom so the file's shape stays "helpers, then rules".
import {
  acceptanceRow,
  acceptanceRows,
  acceptanceRowsFrom,
  acceptanceWaitingTasks as acceptanceWaitingTasksFor,
  mergeWaitingRows,
} from "../../web/src/lib/waiting-queue.js";

/* --------------------------------------------------- TP-0661 · the inbox desk */

/**
 * TP-0661 — the queue's rows are board-wide, so a row names the project it
 * waits in (the badge's prefix + name), a row states how long it has waited in
 * the one named ladder (12 h amber, 72 h red), and the desk's per-project
 * surfaces (rail, duty board, sidebar badges) read one projection.
 */
describe("TP-0661 · the inbox desk's projections", () => {
  const projects = [
    { id: "p1", name: "TaskPanel", prefix: "TP" },
    { id: "p2", name: "QuantTrader", prefix: "QT" },
  ];
  const ids = (tasks) => tasks.map((task) => task.id);

  it("carries the card's project id on every row", () => {
    const [row] = waitingRows([card("1", "TP-1", { project_id: "p1" })], {}, NOW);
    assert.equal(row.projectId, "p1");
    const [accepted] = acceptanceRowsFrom([{ id: "2", identifier: "TP-2", project_id: "p1", acceptance_mode: "human", acceptance_ready: true }], NOW);
    assert.equal(accepted.projectId, "p1");
  });

  it("annotates a row with the badge's prefix and name, read off the project list", () => {
    const rows = annotateProject(
      waitingRows([card("1", "TP-1", { project_id: "p1" }), card("2", "QT-9", { project_id: "p2" })], {}, NOW),
      projects,
    );
    assert.deepEqual(
      rows.map((row) => row.project),
      [
        { id: "p1", prefix: "TP", name: "TaskPanel" },
        { id: "p2", prefix: "QT", name: "QuantTrader" },
      ],
    );
  });

  it("annotates a row of an unknown project with the id and empty faces", () => {
    const [row] = annotateProject(waitingRows([card("1", "ZZ-1", { project_id: "nope" })], {}, NOW), projects);
    assert.deepEqual(row.project, { id: "nope", prefix: "", name: "" });
    const [blank] = annotateProject(waitingRows([card("2", "ZZ-2", { project_id: null })], {}, NOW), projects);
    assert.deepEqual(blank.project, { id: null, prefix: "", name: "" });
  });

  it("states the age ladder once: fresh to 12 h, warn to 72 h, stale past it", () => {
    assert.equal(waitAgeOf(at(0), NOW), "fresh");
    assert.equal(waitAgeOf(at(12 * 60), NOW), "fresh", "12h exactly is not yet amber");
    assert.equal(waitAgeOf(at(12 * 60 + 1), NOW), "warn");
    assert.equal(waitAgeOf(at(72 * 60), NOW), "warn", "72h exactly is not yet red");
    assert.equal(waitAgeOf(at(72 * 60 + 1), NOW), "stale");
    assert.equal(waitAgeOf("", NOW), "fresh", "an unreadable instant is not a colour");
  });

  it("counts the desk's owed cards per project", () => {
    const counts = waitingCountsByProject([
      card("1", "TP-1", { project_id: "p1" }),
      card("2", "QT-1", { project_id: "p2" }),
      card("3", "QT-2", { project_id: "p2" }),
      card("4", "ZZ-1", { project_id: null }),
    ]);
    assert.equal(counts.get("p1"), 1);
    assert.equal(counts.get("p2"), 2);
    assert.equal(counts.get(""), 1, "an unprojected card still counts, under the empty key");
    assert.equal(waitingCountsByProject([]).size, 0);
  });

  it("reads one per-project pulse: running, in-review, todo, the next card, and the owed count", () => {
    const tasks = [
      { id: "1", identifier: "TP-1", project_id: "p1", status: "in_progress", assignee: { display_name: "linus" } },
      { id: "2", identifier: "TP-2", project_id: "p1", status: "in_review", assignee: null },
      { id: "3", identifier: "TP-3", project_id: "p1", status: "todo", title: "Next up", assignee: { display_name: "turing" } },
      { id: "4", identifier: "TP-4", project_id: "p1", status: "backlog", title: "Queued later", assignee: null },
      { id: "5", identifier: "QT-1", project_id: "p2", status: "blocked", assignee: null },
      { id: "6", identifier: "QT-2", project_id: "p2", status: "awaiting", assignee: null },
    ];
    const pulse = projectPulse(tasks, projects);
    assert.deepEqual(
      pulse.map((entry) => entry.project.id),
      ["p1", "p2"],
      "the pulse reads the board's own project order",
    );
    const [tp, qt] = pulse;
    assert.equal(tp.running, 1);
    assert.equal(tp.review, 1);
    assert.equal(tp.todo, 2, "backlog and todo are one 待办 band");
    assert.deepEqual(tp.next, { identifier: "TP-3", title: "Next up", actor: "turing" }, "the next card is the first backlog/todo card in the read's order");
    assert.equal(qt.running, 0);
    assert.equal(qt.review, 0);
    assert.equal(qt.todo, 0, "blocked and awaiting are neither running nor todo");
    assert.deepEqual(qt.next, null);
  });

  it("totals the board for the rail's foot, and skips projects the board does not name", () => {
    const tasks = [
      { id: "1", identifier: "TP-1", project_id: "p1", status: "in_progress" },
      { id: "2", identifier: "TP-2", project_id: "p1", status: "in_review" },
      { id: "3", identifier: "TP-3", project_id: "p1", status: "todo" },
      { id: "4", identifier: "TP-4", project_id: "p1", status: "blocked" },
      { id: "5", identifier: "ZZ-1", project_id: "ghost", status: "todo" },
    ];
    projectPulse(tasks, projects); // the ghost project simply does not render
    assert.deepEqual(
      pulseTotalsOf(tasks),
      { running: 1, review: 1, todo: 2, blocked: 1 },
      "the totals are board-wide, not the listed projects' sum",
    );
  });

  it("enriches waiting rows with priority, card kind, E1–E5 gate, labels, and full multi-line body beyond preview", () => {
    const multiBody = "Choose caching strategy.\n- Option A: SQLite WAL cache (Recommended)\n- Option B: In-memory LRU";
    const [qRow] = waitingRows(
      [
        card("1", "TP-10", {
          priority: "urgent",
          kind: "evolution",
          awaiting_reason: "E5",
          delivery_round: 2,
          subtask_total: 4,
          subtask_done: 3,
          labels: ["arch", "perf"],
        }),
      ],
      { 1: { kind: "question", body: multiBody, created_at: at(900) } },
      NOW,
    );
    assert.equal(qRow.priority, "urgent");
    assert.equal(qRow.cardKind, "evolution");
    assert.equal(qRow.awaitingCategory, "E5");
    assert.equal(qRow.deliveryRound, 2);
    assert.equal(qRow.subtaskTotal, 4);
    assert.equal(qRow.subtaskDone, 3);
    assert.deepEqual(qRow.labels, ["arch", "perf"]);
    assert.equal(qRow.preview, "Choose caching strategy.");
    assert.equal(qRow.hasExtraBody, true);
    assert.match(qRow.bodyRest, /Option A/);

    const [singleRow] = waitingRows(
      [card("2", "TP-11", { awaiting_reason: "blocked", status: "blocked", blocked_reason: "decision" })],
      { 2: { kind: "question", body: "Approve scope?", created_at: at(30) } },
      NOW,
    );
    assert.equal(singleRow.hasExtraBody, false);
    assert.equal(singleRow.bodyRest, "");
    assert.equal(singleRow.awaitingCategory, null);
    assert.equal(singleRow.blockedReason, "decision");
  });

  it("computes the 4-card desk summary, always-on pipeline watchlist, and enriched rail segments/agents", () => {
    const inbox = [
      // 1 awaiting question (warn >12h)
      card("w1", "TP-1", { project_id: "p1", awaiting_reason: "E3", updated_at: at(15 * 60) }),
      // 1 blocked decision (stale >72h)
      card("w2", "QT-1", {
        project_id: "p2",
        status: "blocked",
        awaiting_reason: null,
        blocked_reason: "decision",
        updated_at: at(80 * 60),
      }),
      // 1 human acceptance ready (fresh)
      {
        id: "w3",
        identifier: "TP-2",
        project_id: "p1",
        title: "Ready for human",
        status: "in_review",
        acceptance_mode: "human",
        acceptance_ready: true,
        delivery_round: 1,
        acceptance_count: 2,
        status_changed_at: at(45),
        updated_at: at(45),
        assignee: { display_name: "jobs", kind: "claude" },
      },
      // In-flight: live in_progress + independent review card in_review
      {
        id: "f1",
        identifier: "TP-3",
        project_id: "p1",
        title: "Implement pulse",
        status: "in_progress",
        priority: "high",
        live_session: true,
        updated_at: at(5),
        assignee: { display_name: "linus", kind: "claude" },
      },
      {
        id: "f2",
        identifier: "TP-4",
        project_id: "p1",
        title: "Review: TP-2",
        status: "in_review",
        kind: "review",
        role: "review",
        review_of: "TP-2",
        review_round: 1,
        acceptance_mode: "off",
        acceptance_ready: false,
        status_changed_at: at(15),
        updated_at: at(15),
        assignee: { display_name: "reviewer", kind: "codex" },
      },
      // Non-decision blocked + todo queue
      {
        id: "h1",
        identifier: "QT-2",
        project_id: "p2",
        title: "Feed connector",
        status: "blocked",
        blocked_reason: "dependency",
        stall: { reason: "blocked_dependency", next_step: "Wait for QT-0" },
        updated_at: at(120),
        assignee: { display_name: "turing", kind: "codex" },
      },
      {
        id: "q1",
        identifier: "QT-3",
        project_id: "p2",
        title: "Backtest runner",
        status: "todo",
        priority: "medium",
        updated_at: at(200),
        assignee: { display_name: "linus", kind: "claude" },
      },
    ];

    const merged = annotateProject(
      mergeWaitingRows(
        waitingRows(
          inbox.filter((t) => t.status === "awaiting" || isBlockedDecision(t)),
          {},
          NOW,
        ),
        acceptanceRowsFrom(inbox.filter((t) => t.acceptance_mode === "human" && t.acceptance_ready === true), NOW),
      ),
      projects,
    ).map((r) => ({ ...r, age: waitAgeOf(r.since, NOW) }));

    const summary = waitingSummaryOf(merged, inbox);
    assert.deepEqual(summary.waiting, {
      total: 3,
      question: 1,
      blocked: 1,
      acceptance: 1,
      warn: 1,
      stale: 1,
    });
    assert.deepEqual(summary.running, {
      inProgress: 1,
      live: 1,
      activeAgents: 3, // jobs, linus, reviewer across in_progress / in_review / awaiting
    });
    assert.deepEqual(summary.review, {
      inReview: 2,
      auditing: 1,
      readyForHuman: 1,
    });
    assert.deepEqual(summary.pool, {
      otherBlocked: 1,
      stalled: 1,
      todo: 1,
      backlog: 0,
    });

    const watch = waitingWatchlistOf(inbox, projects, NOW);
    // Queue items w1, w2, w3 must NOT duplicate inside the watchlist
    assert.deepEqual(watch.inFlight.map((r) => r.identifier), ["TP-3", "TP-4"]);
    assert.equal(watch.inFlight[0].live, true);
    assert.equal(watch.inFlight[0].project.prefix, "TP");
    assert.equal(watch.inFlight[1].reviewOf, "TP-2");
    assert.deepEqual(watch.holdsAndNext.map((r) => r.identifier), ["QT-2", "QT-3"]);
    assert.equal(watch.holdsAndNext[0].blockedReason, "dependency");
    assert.equal(watch.holdsAndNext[0].stallReason, "blocked_dependency");

    const pulse = projectPulse(inbox, projects);
    assert.equal(pulse[0].blocked, 0);
    assert.equal(pulse[0].awaiting, 1);
    assert.ok(pulse[0].segments.runningPct > 0 && pulse[0].segments.reviewPct > 0);
    assert.deepEqual(pulse[0].agents, ["jobs", "linus", "reviewer"]);
    assert.equal(pulse[0].liveCount, 1);
    assert.equal(pulse[1].blocked, 2);
  });

  it("prefers claimed_by_actor over assignee across waiting rows, acceptance rows, watchlist, pulse and summary (TP-0844)", () => {
    const projects = [{ id: "p1", name: "TaskPanel", prefix: "TP" }];
    const tasks = [
      card("w1", "TP-10", {
        project_id: "p1",
        status: "awaiting",
        assignee: { display_name: "Developer", kind: "agent" },
        claimed_by_actor: { display_name: "linus", kind: "claude" },
      }),
      card("a1", "TP-11", {
        project_id: "p1",
        status: "in_review",
        acceptance_mode: "human",
        acceptance_ready: true,
        awaiting_reason: null,
        assignee: { display_name: "Developer", kind: "agent" },
        claimed_by_actor: { display_name: "Terry", kind: "human" },
      }),
      card("r1", "TP-12", {
        project_id: "p1",
        status: "in_progress",
        awaiting_reason: null,
        assignee: { display_name: "Terry", kind: "human" },
        claimed_by_actor: { display_name: "jobs", kind: "antigravity" },
      }),
    ];

    const [waitRow] = waitingRows([tasks[0]], {}, NOW);
    assert.equal(waitRow.actor, "linus");
    assert.equal(waitRow.actorKind, "agent");

    const [accRow] = acceptanceRowsFrom([tasks[1]], NOW);
    assert.equal(accRow.actor, "Terry");
    assert.equal(accRow.actorKind, "human");

    const watch = waitingWatchlistOf(tasks, projects, NOW);
    assert.equal(watch.inFlight.length, 1);
    assert.equal(watch.inFlight[0].actor, "jobs");
    assert.equal(watch.inFlight[0].actorKind, "agent");

    const pulse = projectPulse(tasks, projects);
    assert.deepEqual(pulse[0].agents, ["jobs", "linus"]);

    const summary = waitingSummaryOf([waitRow, accRow], tasks);
    assert.equal(summary.running.activeAgents, 2);
  });
});
