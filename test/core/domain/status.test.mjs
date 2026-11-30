/**
 * Step 2: the state machine, exhaustively.
 *
 * The expected whitelist below is written out independently of
 * `domain/status.mjs` (literal pairs, not a re-export) so a typo in the module
 * is a red test rather than a self-fulfilling assertion. Every ordered pair is
 * walked — `statuses²`, derived, so a future status cannot sneak in without
 * extending the table *and* cannot be added by editing a hard-coded count.
 */

import assert from "node:assert/strict";
import test, { describe, it } from "node:test";

import { STATUS, STATUSES, TASK_KIND } from "../../../src/core/domain/enums.mjs";
import {
  ALLOWED_TRANSITIONS,
  CLAIMABLE_STATUS,
  EPIC_ONLY_TRANSITIONS,
  ROUND_BUMPING_EXITS,
  TERMINAL_STATUSES,
  allowedTargets,
  assertTransition,
  bumpsDeliveryRound,
  canTransition,
  holdsClaim,
  isClaimable,
  isKnownStatus,
  isTerminalStatus,
  leavesClaimCycle,
  requiresReport,
  transitionPolicyFor,
  transitionReasonCode,
} from "../../../src/core/domain/status.mjs";
import { DomainError } from "../../../src/foundation/errors.mjs";
import {
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  TERMINAL_STATUSES as FOUNDATION_TERMINAL_STATUSES,
} from "../../../src/foundation/constants.mjs";

/** F1 ruling, option A — transcribed from the card, not from the module. */
const EXPECTED_ALLOWED = {
  backlog: ["todo", "canceled"],
  todo: ["backlog", "in_progress", "blocked", "canceled"],
  // M1 — `awaiting` joins as the fifth exit from `in_progress`, and is its own
  // row below. The card's conversion rules: entry only from `in_progress`;
  // `→ canceled` allowed; `→ blocked` / `→ in_review` / `→ done` forbidden.
  // TP-0125 — `backlog` is a direct exit: leaving the claim cycle must not need
  // the `todo` hop, which would re-enqueue the card on the way out.
  in_progress: ["in_review", "blocked", "todo", "backlog", "canceled", "awaiting"],
  // 0034 — the answered card re-queues (`todo`); `in_progress` stays for a live
  // worker. `→ blocked` / `→ in_review` / `→ done` remain forbidden.
  awaiting: ["in_progress", "todo", "canceled"],
  // TP-0125 — a delivered card can be abandoned in one move; the old two-hop
  // (`→ in_progress → canceled`) briefly returned it to the work cycle.
  in_review: ["done", "in_progress", "blocked", "canceled"],
  // TP-0127 — `backlog` is the exit that does not re-enter dispatch; the other
  // three stay (unblock into the work, the review repair edge, abandon).
  blocked: ["todo", "backlog", "in_progress", "in_review", "canceled"],
  // The reopen edge: a finished card may go back to the queue, and nowhere
  // else. `in_progress` is deliberately absent — it would be a work state
  // without the claim that a `todo → in_progress` move stamps.
  done: ["todo"],
  canceled: ["todo"],
};

/** Every ordered pair, derived: `statuses²`. */
const ALL_PAIRS = STATUSES.flatMap((from) => STATUSES.map((to) => [from, to]));
/** The whitelisted pairs, counted from the independent table above. */
const WHITELISTED = Object.values(EXPECTED_ALLOWED).reduce((sum, list) => sum + list.length, 0);

describe("domain/status — the whitelist table", () => {
  it("covers every status exactly once, and walks every ordered pair", () => {
    assert.deepEqual(
      [...STATUSES].sort(),
      Object.keys(EXPECTED_ALLOWED).sort(),
      "the table below must name every status — no more, no fewer",
    );
    assert.equal(ALL_PAIRS.length, STATUSES.length ** 2);
  });

  it("walks every pair against the F1 ruling", () => {
    for (const [from, to] of ALL_PAIRS) {
      const expected = EXPECTED_ALLOWED[from].includes(to);
      assert.equal(
        canTransition(from, to),
        expected,
        `${from} → ${to} should be ${expected ? "allowed" : "rejected"}`,
      );
    }
  });

  it("never allows a self-transition and never allows a no-op out of a status", () => {
    for (const status of STATUSES) {
      assert.equal(canTransition(status, status), false, `${status} → ${status}`);
    }
  });

  it("makes done reachable ONLY from in_review", () => {
    const into = STATUSES.filter((from) => canTransition(from, STATUS.DONE));
    assert.deepEqual(into, [STATUS.IN_REVIEW]);
  });

  it("keeps both in_review exits that start a new delivery round (F3)", () => {
    assert.deepEqual([...ROUND_BUMPING_EXITS].sort(), ["blocked", "in_progress"]);
    assert.deepEqual(allowedTargets(STATUS.IN_REVIEW), ["done", "in_progress", "blocked", "canceled"]);
    // TP-0125 — a terminal move from review does not start a new round; the
    // card is finished, and a reopen is the family that bumps.
    assert.equal(bumpsDeliveryRound("in_review", "canceled"), false);
    assert.equal(bumpsDeliveryRound("canceled", "todo"), true);
    for (const [from, to] of ALL_PAIRS) {
      const expected =
        (from === STATUS.IN_REVIEW && ROUND_BUMPING_EXITS.includes(to)) ||
        (isTerminalStatus(from) && to === STATUS.TODO);
      assert.equal(bumpsDeliveryRound(from, to), expected, `bump ${from} → ${to}`);
    }
  });

  it("exposes the same table through ALLOWED_TRANSITIONS", () => {
    for (const status of STATUSES) {
      assert.deepEqual([...ALLOWED_TRANSITIONS[status]], EXPECTED_ALLOWED[status]);
      assert.deepEqual([...allowedTargets(status)], EXPECTED_ALLOWED[status]);
    }
    assert.deepEqual([...allowedTargets("nonsense")], []);
  });
});

describe("domain/status — the wire values have one home (TS-11/TS-12)", () => {
  it("composes STATUS and STATUSES from the foundation constants", () => {
    // TP-0491 — the literals live in `foundation/constants.mjs`; the closed
    // enumeration is still defined here, and its order and keys do not move.
    assert.equal(STATUS.BACKLOG, STATUS_BACKLOG);
    assert.equal(STATUS.TODO, STATUS_TODO);
    assert.equal(STATUS.IN_PROGRESS, STATUS_IN_PROGRESS);
    assert.equal(STATUS.IN_REVIEW, STATUS_IN_REVIEW);
    assert.equal(STATUS.BLOCKED, STATUS_BLOCKED);
    assert.equal(STATUS.DONE, STATUS_DONE);
    assert.equal(STATUS.CANCELED, STATUS_CANCELED);
    assert.equal(STATUS.AWAITING, STATUS_AWAITING);
    assert.deepEqual([...STATUSES], [
      STATUS_BACKLOG,
      STATUS_TODO,
      STATUS_IN_PROGRESS,
      STATUS_IN_REVIEW,
      STATUS_BLOCKED,
      STATUS_DONE,
      STATUS_CANCELED,
      STATUS_AWAITING,
    ]);
  });

  it("shares the foundation terminal set instead of re-spelling it", () => {
    assert.deepEqual([...TERMINAL_STATUSES], [...FOUNDATION_TERMINAL_STATUSES]);
  });
});

describe("domain/status — terminals, claimability, gate", () => {
  it("marks done/canceled terminal and nothing else", () => {
    assert.deepEqual([...TERMINAL_STATUSES].sort(), ["canceled", "done"]);
    for (const status of STATUSES) {
      assert.equal(isTerminalStatus(status), TERMINAL_STATUSES.includes(status), status);
    }
    // Terminal statuses are no longer "no exit at all": their only exit is the
    // reopen edge. Everything else still has at least one target.
    assert.deepEqual(STATUSES.filter((s) => allowedTargets(s).length === 0), []);
    assert.deepEqual(allowedTargets(STATUS.DONE), [STATUS.TODO]);
    assert.deepEqual(allowedTargets(STATUS.CANCELED), [STATUS.TODO]);
  });

  it("only todo is claimable, and only in_review demands a report", () => {
    assert.equal(CLAIMABLE_STATUS, "todo");
    assert.deepEqual(STATUSES.filter(isClaimable), ["todo"]);
    assert.deepEqual(STATUSES.filter(requiresReport), ["in_review"]);
  });

  it("recognises known statuses case-sensitively", () => {
    for (const status of STATUSES) assert.equal(isKnownStatus(status), true, status);
    for (const bad of ["", "READY", "Todo", "ready", "failed", null, 42]) {
      assert.equal(isKnownStatus(bad), false, String(bad));
    }
  });
});

/**
 * TP-0125 — the one predicate every interrupt writer shares: a turn is orphaned
 * exactly when the card leaves the claim cycle. It is stated over the table, not
 * over an enumeration of edges, so a future status is classified by `holdsClaim`
 * alone.
 */
describe("domain/status — leaving the claim cycle", () => {
  it("is exactly holdsClaim(from) && !holdsClaim(to) on every ordered pair", () => {
    for (const [from, to] of ALL_PAIRS) {
      assert.equal(
        leavesClaimCycle(from, to),
        holdsClaim(from) && !holdsClaim(to),
        `${from} → ${to}`,
      );
    }
  });

  it("names the claim-holding statuses once", () => {
    assert.deepEqual(
      STATUSES.filter(holdsClaim),
      ["in_progress", "in_review", "blocked", "awaiting"],
    );
  });

  it("covers every new direct exit, and the benign terminal moves", () => {
    for (const [from, to] of [
      ["in_progress", "backlog"],
      ["in_progress", "todo"],
      ["in_progress", "canceled"],
      ["in_progress", "done"],
      ["awaiting", "todo"],
      ["in_review", "canceled"],
      ["in_review", "done"],
      ["blocked", "todo"],
    ]) {
      assert.equal(leavesClaimCycle(from, to), true, `${from} → ${to} leaves the cycle`);
    }
    for (const [from, to] of [
      ["in_progress", "in_review"],
      ["in_progress", "awaiting"],
      ["in_review", "in_progress"],
      ["blocked", "in_progress"],
      ["todo", "in_progress"],
      ["backlog", "todo"],
    ]) {
      assert.equal(leavesClaimCycle(from, to), false, `${from} → ${to} stays inside the cycle`);
    }
  });
});

describe("domain/status — rejection codes", () => {
  it("maps every rejected pair to the trigger's reason code", () => {
    let rejected = 0;
    for (const [from, to] of ALL_PAIRS) {
      const reason = transitionReasonCode(from, to);
      if (canTransition(from, to)) {
        assert.equal(reason, null, `${from} → ${to}`);
        continue;
      }
      rejected += 1;
      assert.equal(reason, isTerminalStatus(from) ? "TERMINAL_STATE" : "INVALID_TRANSITION");
    }
    assert.equal(rejected, STATUSES.length ** 2 - WHITELISTED, "every pair minus the whitelisted ones");
  });

  it("keeps `awaiting` a real exit with three doors, and no gate bypass (M1/0034)", () => {
    // The card's conversion rules, asserted against the independent table rather
    // than against the module's own answer. 0034 adds the re-queue door.
    assert.deepEqual(allowedTargets("awaiting"), ["in_progress", "todo", "canceled"]);
    assert.deepEqual(
      STATUSES.filter((from) => canTransition(from, "awaiting")),
      ["in_progress"],
      "in_progress → awaiting is the only entry",
    );
    for (const forbidden of ["blocked", "in_review", "done"]) {
      assert.equal(canTransition("awaiting", forbidden), false, `awaiting → ${forbidden} must stay forbidden`);
    }
    assert.equal(isTerminalStatus("awaiting"), false);
    assert.equal(allowedTargets("awaiting").length > 0, true, "a non-terminal status must have an exit");
    assert.deepEqual(TERMINAL_STATUSES.slice().sort(), ["canceled", "done"]);
  });

  it("does not start a delivery round on awaiting → in_progress (M1)", () => {
    // The round is a property of *leaving `in_review`* (F3). `awaiting` is
    // entered from `in_progress` and resumed back into it, so the card never
    // left; the same round's report must therefore still count.
    assert.equal(bumpsDeliveryRound("awaiting", "in_progress"), false);
    assert.equal(ROUND_BUMPING_EXITS.includes("awaiting"), false);
    assert.equal(ROUND_BUMPING_EXITS.includes("in_progress"), true, "only as an exit *from in_review*");
    assert.equal(bumpsDeliveryRound("in_review", "in_progress"), true);
    // and it is never an entry into the delivery-gated status either
    assert.equal(requiresReport("awaiting"), false);
  });

  it("assertTransition returns the target or throws a DomainError with that code", () => {
    assert.equal(assertTransition("todo", "in_progress"), "in_progress");
    // The reopen edge is a real transition, for a task and for an epic.
    assert.equal(assertTransition("done", "todo"), "todo");
    assert.equal(assertTransition("canceled", "todo"), "todo");
    assert.equal(assertTransition("done", "todo", TASK_KIND.EPIC), "todo");

    assert.throws(
      () => assertTransition("done", "in_progress"),
      (err) => {
        assert.ok(err instanceof DomainError);
        assert.equal(err.code, "TERMINAL_STATE");
        assert.equal(err.http, 409);
        assert.deepEqual(err.details.allowed, ["todo"]);
        return true;
      },
    );

    assert.throws(
      () => assertTransition("backlog", "done"),
      (err) => {
        assert.equal(err.code, "INVALID_TRANSITION");
        assert.deepEqual(err.details.allowed, ["todo", "canceled"]);
        return true;
      },
    );

    assert.throws(
      () => assertTransition("nope", "todo"),
      (err) => {
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.equal(err.http, 400);
        return true;
      },
    );
  });
});

/**
 * The epic overlay (0024).
 *
 * An `epic` is the one kind that can never be `in_progress` — it is a container,
 * never claimed — so the whitelist has exactly one gap for it: the route from
 * `todo` (the status `issue create --kind epic` births in) into `in_review`. The
 * expected overlay below is written out literally, independently of the module,
 * the same way `EXPECTED_ALLOWED` is.
 */
describe("domain/status — the epic overlay (0024)", () => {
  /** The only pair an epic may take that a `task` may not. */
  const EPIC_EXTRA = [["todo", "in_review"]];

  const isExtra = (from, to) => EPIC_EXTRA.some(([f, t]) => f === from && t === to);

  it("adds exactly that one pair, and adds it for no other kind", () => {
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        const base = EXPECTED_ALLOWED[from].includes(to);
        assert.equal(canTransition(from, to, TASK_KIND.EPIC), base || isExtra(from, to), `epic ${from} → ${to}`);
        for (const kind of [undefined, TASK_KIND.TASK, TASK_KIND.DEPLOY, null]) {
          assert.equal(canTransition(from, to, kind), base, `${kind ?? "unstated"} ${from} → ${to}`);
        }
      }
    }
    assert.deepEqual([...EPIC_ONLY_TRANSITIONS[STATUS.TODO]], ["in_review"]);
    assert.deepEqual(Object.keys(EPIC_ONLY_TRANSITIONS), [STATUS.TODO], "one row, not a table");
  });

  it("overlays the row instead of rewriting it", () => {
    assert.deepEqual(
      [...allowedTargets(STATUS.TODO, TASK_KIND.EPIC)],
      [...EXPECTED_ALLOWED.todo, "in_review"],
      "the epic row is the task row plus the one pair",
    );
    assert.deepEqual([...allowedTargets(STATUS.TODO)], EXPECTED_ALLOWED.todo);
    for (const status of STATUSES) {
      assert.deepEqual([...ALLOWED_TRANSITIONS[status]], EXPECTED_ALLOWED[status], "the base table never moves");
      if (status !== STATUS.TODO) {
        assert.deepEqual([...allowedTargets(status, TASK_KIND.EPIC)], EXPECTED_ALLOWED[status], status);
      }
    }
  });

  it("is about *delivery*, never about *claiming*", () => {
    // `todo → in_progress` stays on the epic's row — the table has no opinion on
    // who may claim; it is `decideClaim` that refuses an epic. Widening this
    // would be the one thing the card forbids, so it is asserted, not assumed.
    assert.equal(canTransition(STATUS.TODO, STATUS.IN_PROGRESS, TASK_KIND.EPIC), true);
    assert.equal(isClaimable(STATUS.TODO), true);
  });

  it("refuses with the epic's own allowed set in the details", () => {
    assert.equal(assertTransition(STATUS.TODO, STATUS.IN_REVIEW, TASK_KIND.EPIC), "in_review");
    assert.throws(
      () => assertTransition(STATUS.TODO, STATUS.IN_REVIEW),
      (err) => {
        assert.equal(err.code, "INVALID_TRANSITION");
        assert.deepEqual(err.details.allowed, EXPECTED_ALLOWED.todo);
        return true;
      },
    );
    assert.throws(
      () => assertTransition(STATUS.TODO, STATUS.DONE, TASK_KIND.EPIC),
      (err) => {
        assert.equal(err.code, "INVALID_TRANSITION");
        assert.deepEqual(err.details.allowed, [...EXPECTED_ALLOWED.todo, "in_review"]);
        return true;
      },
    );
  });

  it("moves the reason code, and nothing else, with the pair", () => {
    assert.equal(transitionReasonCode(STATUS.TODO, STATUS.IN_REVIEW, TASK_KIND.EPIC), null);
    assert.equal(transitionReasonCode(STATUS.TODO, STATUS.IN_REVIEW), "INVALID_TRANSITION");
    assert.equal(transitionReasonCode(STATUS.BACKLOG, STATUS.IN_REVIEW, TASK_KIND.EPIC), "INVALID_TRANSITION");
    for (const terminal of TERMINAL_STATUSES) {
      assert.equal(canTransition(terminal, STATUS.IN_REVIEW, TASK_KIND.EPIC), false);
      assert.equal(transitionReasonCode(terminal, STATUS.IN_REVIEW, TASK_KIND.EPIC), "TERMINAL_STATE");
    }
    assert.equal(canTransition("nonsense", STATUS.IN_REVIEW, TASK_KIND.EPIC), false);
  });

  it("still reaches done only through in_review — for an epic too", () => {
    assert.deepEqual(STATUSES.filter((from) => canTransition(from, STATUS.DONE, TASK_KIND.EPIC)), [STATUS.IN_REVIEW]);
    for (const start of STATUSES) {
      if (start === STATUS.IN_REVIEW) continue;
      const seen = new Set();
      const queue = [...allowedTargets(start, TASK_KIND.EPIC)];
      while (queue.length > 0) {
        const next = queue.shift();
        if (next === STATUS.IN_REVIEW || seen.has(next)) continue;
        seen.add(next);
        queue.push(...allowedTargets(next, TASK_KIND.EPIC));
      }
      assert.equal(seen.has(STATUS.DONE), false, `epic ${start} reaches done without passing in_review`);
    }
  });

  it("does not move the round or the gate with the pair", () => {
    assert.equal(bumpsDeliveryRound(STATUS.TODO, STATUS.IN_REVIEW), false, "todo is not a round-bumping source");
    assert.equal(requiresReport(STATUS.IN_REVIEW), true, "and the gate still asks for a report");
  });
});

describe("domain/status — the card-derived policy", () => {
  const CARD_SHAPES = [];
  for (const from of STATUSES) {
    for (const kind of ["task", "epic"]) {
      for (const mode of ["off", "auto", "human"]) {
        for (const reviewCard of [false, true]) {
          CARD_SHAPES.push({
            status: from,
            kind,
            acceptanceMode: mode,
            reviewOfId: reviewCard ? "orig-1" : null,
            meta: {},
          });
        }
      }
    }
  }

  it("agrees with the primitives on every pair, kind, mode and review shape", () => {
    for (const card of CARD_SHAPES) {
      const policy = transitionPolicyFor(card);
      const reviewCard = card.reviewOfId !== null;
      const label = `${card.status}/${card.kind}/${card.acceptanceMode}${reviewCard ? "/review" : ""}`;
      assert.deepEqual(
        policy.allowed,
        allowedTargets(card.status, card.kind, card.acceptanceMode, reviewCard),
        `${label}: allowed`,
      );
      for (const to of STATUSES) {
        assert.equal(
          policy.can(to),
          canTransition(card.status, to, card.kind, card.acceptanceMode, reviewCard),
          `${label}: can(${to})`,
        );
        assert.equal(
          policy.reason(to),
          transitionReasonCode(card.status, to, card.kind, card.acceptanceMode, reviewCard),
          `${label}: reason(${to})`,
        );
      }
    }
  });

  it("reads the wire spelling too", () => {
    const policy = transitionPolicyFor({
      status: "in_progress",
      kind: "task",
      acceptance_mode: "off",
      review_of_id: null,
    });
    assert.equal(policy.can("done"), true, "an ordinary off card keeps the direct edge");
  });

  it("withholds the off direct edge from a review card", () => {
    const policy = transitionPolicyFor({
      status: "in_progress",
      kind: "task",
      acceptanceMode: "off",
      reviewOfId: "orig-1",
    });
    assert.equal(policy.can("done"), false);
    assert.equal(policy.reason("done"), "INVALID_TRANSITION");
    assert.deepEqual(policy.allowed, ["in_review", "blocked", "todo", "backlog", "canceled", "awaiting"]);
  });

  it("exposes the round bump and the report requirement", () => {
    const policy = transitionPolicyFor({ status: "in_review", kind: "task", acceptanceMode: "auto", meta: {} });
    assert.equal(policy.bumpsRound("in_progress"), true);
    assert.equal(policy.bumpsRound("done"), false);
    assert.equal(policy.requiresReport("in_review"), true);
    assert.equal(policy.requiresReport("done"), false);
  });

  it("assert throws the same code the primitive would", () => {
    const policy = transitionPolicyFor({ status: "done", kind: "task", acceptanceMode: "off", meta: {} });
    assert.throws(() => policy.assert("in_progress"), (err) => err instanceof DomainError && err.code === "TERMINAL_STATE");
    assert.equal(policy.assert("todo"), "todo", "the reopen edge is returned for chaining");
  });
});
