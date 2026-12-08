/**
 * Step 8: the claim decision (I1/I2), pure and clock-injected.
 *
 * T-20261009-230500-claimassignee tightened what a claim means on the execution
 * side: a card routed to someone (`assignee`) may only be claimed by that
 * someone; an unassigned card is an open pool. Past six hours the lock rots but
 * the route does not: the assignee recovers its own card, and anybody else needs
 * the documented `--allow-steal --reason` — every takeover is audited.
 */

import assert from "node:assert/strict";
import test, { describe, it } from "node:test";

import {
  AUTO_CLAIM_EXCLUDED_KINDS,
  CLAIM_ACTIONS,
  assertClaimable,
  decideClaim,
  explainLostClaim,
  isAssignee,
  isAutoClaimableKind,
} from "../../../src/core/domain/claim.mjs";
import { DomainError } from "../../../src/foundation/errors.mjs";

const NOW = "2026-10-08T00:10:00.000Z";
const FRESH = "2026-10-08T00:05:00.000Z"; // 5 minutes old
const MID = "2026-10-07T23:00:00.000Z"; // 70 minutes old — past fresh, before 6h
const VERY_STALE = "2026-10-07T12:00:00.000Z"; // 12h10m old — past the 6h window
const AT_THE_EDGE = "2026-10-08T00:00:00.000Z"; // exactly HEARTBEAT_FRESH_MS old
const AT_SIX_HOURS = "2026-10-07T18:10:00.000Z"; // exactly CLAIM_STALE_ANY_MS old
const JUST_PAST_SIX_HOURS = "2026-10-07T18:09:59.999Z"; // 6h + 1ms old

/** The dictionary entry `linus` — what `resolveAssignee` returns for the card. */
const LINUS = { id: "dict-linus", displayName: "Linus", normalizedName: "linus", kind: "agent" };
const resolveLinus = () => LINUS;
/** A card with no assignee resolves to `null` — an open pool. */
const resolveNone = () => null;

const task = (overrides = {}) => ({
  id: "task-1",
  identifier: "PROJ-0001",
  status: "todo",
  kind: "task",
  assigneeId: null,
  claimedBy: null,
  heartbeatAt: null,
  ...overrides,
});

describe("domain/claim — isAssignee", () => {
  it("treats an unassigned card as open to everyone", () => {
    assert.equal(isAssignee(task(), "anyone", resolveNone), true);
    assert.equal(isAssignee(task(), "anyone", null), true);
  });

  it("treats a dangling assignee reference (an id with no entry) as open to everyone", () => {
    // `assigneeId` has a value but the dictionary has no such entry: there is no
    // route to violate, so the card is an open pool rather than a lock-out.
    assert.equal(isAssignee(task({ assigneeId: "dict-ghost" }), "anyone", resolveNone), true);
    assert.equal(isAssignee(task({ assigneeId: "dict-ghost" }), "anyone", null), true);

    // And the claim itself is allowed — a dangling route is no route to violate.
    const verdict = decideClaim(task({ assigneeId: "dict-ghost" }), {
      actor: "anyone",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(verdict.action, CLAIM_ACTIONS.TAKE);
    assert.equal(verdict.code, null);
  });

  it("matches the actor against the dictionary entry, normalised", () => {
    const assigned = task({ assigneeId: "dict-linus" });
    assert.equal(isAssignee(assigned, "linus", resolveLinus), true, "lowercase actor vs display Linus");
    assert.equal(isAssignee(assigned, " LINUS ", resolveLinus), true, "trim + case fold");
    assert.equal(isAssignee(assigned, "dict-linus", resolveLinus), true, "the dictionary id also names it");
    assert.equal(isAssignee(assigned, "elon", resolveLinus), false);
  });

  it("enforces concrete assigneeKind platform lock and allows any concrete agent platform for assigneeKind=agent", () => {
    const pinned = task({ assigneeId: "dict-linus", assigneeKind: "claude" });
    assert.equal(isAssignee(pinned, "linus", resolveLinus, "claude"), true);
    assert.equal(isAssignee(pinned, "linus", resolveLinus, "Claude"), true, "platform comparison is case-insensitive");
    assert.equal(isAssignee(pinned, "linus", resolveLinus, "codex"), false, "mismatched concrete platform refused");
    assert.equal(isAssignee(pinned, "linus", resolveLinus, "agent"), false, "generic agent kind cannot satisfy concrete lock");
    assert.equal(isAssignee(pinned, "linus", resolveLinus, "human"), false, "human cannot satisfy concrete platform lock");
    assert.equal(isAssignee(pinned, "linus", resolveLinus, undefined), false, "missing actorKind cannot satisfy concrete lock");

    const generic = task({ assigneeId: "dict-linus", assigneeKind: "agent" });
    assert.equal(isAssignee(generic, "linus", resolveLinus, "claude"), true);
    assert.equal(isAssignee(generic, "linus", resolveLinus, "codex"), true);
    assert.equal(isAssignee(generic, "linus", resolveLinus, "antigravity"), true);
    assert.equal(isAssignee(generic, "elon", resolveLinus, "codex"), false, "name still must match");

    const humanAssigned = task({ assigneeId: "dict-linus", assigneeKind: "human" });
    assert.equal(isAssignee(humanAssigned, "linus", resolveLinus, "human"), true);
    const nullKind = task({ assigneeId: "dict-linus", assigneeKind: null });
    assert.equal(isAssignee(nullKind, "linus", resolveLinus, "codex"), true);
  });
});

describe("domain/claim — decide", () => {
  it("takes an unclaimed, unassigned todo task", () => {
    assert.deepEqual(decideClaim(task(), { actor: "linus", now: NOW, resolveAssignee: resolveNone }), {
      action: CLAIM_ACTIONS.TAKE,
      code: null,
    });
  });

  it("lets the assignee claim their own card (normalised identity)", () => {
    const verdict = decideClaim(task({ assigneeId: "dict-linus" }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveLinus,
    });
    assert.equal(verdict.action, CLAIM_ACTIONS.TAKE);
    assert.equal(verdict.code, null);
  });

  it("refuses a card assigned to somebody else (not_assignee)", () => {
    const verdict = decideClaim(task({ assigneeId: "dict-linus" }), {
      actor: "elon",
      now: NOW,
      resolveAssignee: resolveLinus,
    });
    assert.equal(verdict.action, CLAIM_ACTIONS.INVALID);
    assert.equal(verdict.code, "not_assignee");
    assert.match(verdict.reason, /Linus|assignee/);
  });

  it("takes somebody else's card with allowSteal, recording who it came from", () => {
    const verdict = decideClaim(task({ assigneeId: "dict-linus" }), {
      actor: "elon",
      now: NOW,
      resolveAssignee: resolveLinus,
      allowSteal: true,
    });
    assert.equal(verdict.action, CLAIM_ACTIONS.TAKE);
    assert.equal(verdict.code, null);
    assert.equal(verdict.steal, true);
    assert.equal(verdict.stolenFrom, "Linus");
  });

  it("gates concrete assigneeKind platform lock on todo and >6h stale claims, with --allow-steal override", () => {
    const pinnedTodo = task({ assigneeId: "dict-linus", assigneeKind: "claude" });
    assert.equal(
      decideClaim(pinnedTodo, { actor: "linus", actorKind: "claude", now: NOW, resolveAssignee: resolveLinus }).action,
      CLAIM_ACTIONS.TAKE,
    );
    const crossTodo = decideClaim(pinnedTodo, {
      actor: "linus",
      actorKind: "codex",
      now: NOW,
      resolveAssignee: resolveLinus,
    });
    assert.equal(crossTodo.action, CLAIM_ACTIONS.INVALID);
    assert.equal(crossTodo.code, "not_assignee");
    assert.match(crossTodo.reason, /claude/);

    const stolenTodo = decideClaim(pinnedTodo, {
      actor: "linus",
      actorKind: "codex",
      now: NOW,
      allowSteal: true,
      resolveAssignee: resolveLinus,
    });
    assert.equal(stolenTodo.action, CLAIM_ACTIONS.TAKE);
    assert.equal(stolenTodo.steal, true);

    const genericTodo = task({ assigneeId: "dict-linus", assigneeKind: "agent" });
    for (const actorKind of ["claude", "codex", "pi", "antigravity"]) {
      const ok = decideClaim(genericTodo, { actor: "linus", actorKind, now: NOW, resolveAssignee: resolveLinus });
      assert.equal(ok.action, CLAIM_ACTIONS.TAKE, actorKind);
      assert.equal(ok.code, null, actorKind);
    }

    const pinnedStale = task({
      status: "in_progress",
      assigneeId: "dict-linus",
      assigneeKind: "claude",
      claimedBy: "elon",
      heartbeatAt: VERY_STALE,
    });
    const staleWrongKind = decideClaim(pinnedStale, {
      actor: "linus",
      actorKind: "codex",
      now: NOW,
      resolveAssignee: resolveLinus,
    });
    assert.equal(staleWrongKind.action, CLAIM_ACTIONS.INVALID);
    assert.equal(staleWrongKind.code, "not_assignee");
    assert.match(staleWrongKind.reason, /--allow-steal/);

    const staleRightKind = decideClaim(pinnedStale, {
      actor: "linus",
      actorKind: "claude",
      now: NOW,
      resolveAssignee: resolveLinus,
    });
    assert.equal(staleRightKind.action, CLAIM_ACTIONS.TAKE);
    assert.equal(staleRightKind.override, undefined);

    const staleStolen = decideClaim(pinnedStale, {
      actor: "linus",
      actorKind: "codex",
      now: NOW,
      allowSteal: true,
      resolveAssignee: resolveLinus,
    });
    assert.equal(staleStolen.action, CLAIM_ACTIONS.TAKE);
    assert.equal(staleStolen.override, true);
  });

  it("refuses an epic — a grouping card is never claimed", () => {
    for (const resolveAssignee of [resolveNone, resolveLinus]) {
      const verdict = decideClaim(task({ kind: "epic", assigneeId: "dict-linus" }), {
        actor: "linus",
        now: NOW,
        resolveAssignee,
        allowSteal: true,
      });
      assert.equal(verdict.action, CLAIM_ACTIONS.INVALID);
      assert.equal(verdict.code, "not_claimable");
    }
  });

  it("refuses an epic in in_progress as unclaimable, not as I2 corruption", () => {
    // T-20261018-060214. The container auto-start leaves `claimed_by = NULL` in
    // `in_progress` on purpose; the claim gate must answer "an epic is not
    // claimable" — its standing public rule — rather than reading the designed
    // state as a corrupt work card. The same holds for a promoted-in-place epic
    // that still carries an old holder.
    for (const claimedBy of [null, "a-9"]) {
      const verdict = decideClaim(
        task({ kind: "epic", status: "in_progress", claimedBy, heartbeatAt: claimedBy === null ? null : FRESH }),
        { actor: "linus", now: NOW, resolveAssignee: resolveNone },
      );
      assert.equal(verdict.action, CLAIM_ACTIONS.INVALID);
      assert.equal(verdict.code, "not_claimable");
      assert.notEqual(verdict.code, "EXECUTION_STATE_CORRUPT");
    }
  });

  it("withholds every container from the poll's read (0038 retired deploy)", () => {
    // The claim gate refuses a container outright (above); the candidate read
    // also withholds it. `deploy` is no longer a kind at all — a card that needs
    // an independent gate says `acceptance_mode: auto` instead. ADR 0027 adds
    // `evolution` to the same rule.
    assert.deepEqual(AUTO_CLAIM_EXCLUDED_KINDS, ["epic", "evolution"]);
    assert.equal(isAutoClaimableKind("epic"), false);
    assert.equal(isAutoClaimableKind("evolution"), false);
    assert.equal(isAutoClaimableKind("task"), true);
  });

  it("refuses backlog and every other non-todo status", () => {
    for (const status of ["backlog", "in_review", "blocked", "done", "canceled"]) {
      const verdict = decideClaim(task({ status }), { actor: "linus", now: NOW, resolveAssignee: resolveNone });
      assert.equal(verdict.action, CLAIM_ACTIONS.INVALID, status);
      assert.equal(verdict.code, "INVALID_TRANSITION", status);
    }
  });
});

describe("domain/claim — the in_progress windows", () => {
  const held = (overrides = {}) => task({ status: "in_progress", claimedBy: "elon", ...overrides });

  // M1 · A1 — the takeover window is a property of `in_progress` and of nothing
  // else. An `awaiting` card is *supposed* to have a stale heartbeat (nobody is
  // running), so reading that age as "gone, up for grabs" would hand a card that
  // is parked on a human to whichever agent scanned next.
  it("never takes over an awaiting card, however stale its heartbeat (M1 · A1)", () => {
    for (const heartbeatAt of [VERY_STALE, MID, FRESH, null]) {
      const verdict = decideClaim(task({ status: "awaiting", claimedBy: "elon", heartbeatAt }), {
        actor: "linus",
        now: NOW,
        resolveAssignee: resolveNone,
        allowSteal: true,
      });
      assert.equal(verdict.action, CLAIM_ACTIONS.INVALID, `heartbeat ${heartbeatAt}`);
      assert.equal(verdict.code, "INVALID_TRANSITION");
      assert.equal(verdict.reclaim, undefined, "no takeover, not even an audited one");
    }
    // ...and the same inputs for an in_progress card *do* take over, so the
    // status is what decided it.
    const stale = decideClaim(held({ claimedBy: "elon", heartbeatAt: VERY_STALE }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(stale.action, CLAIM_ACTIONS.TAKE);
    assert.equal(stale.reclaim, true);
  });

  it("reuses the same actor's fresh claim without resetting anything", () => {
    const row = held({ claimedBy: "linus", heartbeatAt: FRESH });
    const verdict = decideClaim(row, { actor: "linus", now: NOW, resolveAssignee: resolveNone });
    assert.equal(verdict.action, CLAIM_ACTIONS.REUSE);
    assert.equal(verdict.code, null);
    assert.equal(row.heartbeatAt, FRESH, "deciding is a pure read");
  });

  it("refuses somebody else's fresh claim (I2)", () => {
    const verdict = decideClaim(held({ heartbeatAt: FRESH }), { actor: "linus", now: NOW, resolveAssignee: resolveNone });
    assert.equal(verdict.action, CLAIM_ACTIONS.CONFLICT);
    assert.equal(verdict.code, "EXECUTION_ACTIVE");
    assert.match(verdict.reason, /elon/);
  });

  it("names the holder through describeHolder, not the raw actor id (Phase 7)", () => {
    // `claimedBy` is an actor **id** since 0020; the command layer injects a
    // resolver so the refusal reads a person, not a uuid.
    const verdict = decideClaim(held({ claimedBy: "a-9", heartbeatAt: FRESH }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
      describeHolder: (id) => (id === "a-9" ? "elon" : null),
    });
    assert.equal(verdict.code, "EXECUTION_ACTIVE");
    assert.match(verdict.reason, /elon/);
    assert.doesNotMatch(verdict.reason, /a-9/);

    // With no resolver the id stands in — the same fallback the wire ref uses.
    const plain = decideClaim(held({ claimedBy: "a-9", heartbeatAt: FRESH }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(plain.code, "EXECUTION_ACTIVE");
    assert.match(plain.reason, /a-9/);
  });

  it("flags in_progress with nobody claiming it as corruption (I2)", () => {
    for (const claimedBy of [null, undefined, ""]) {
      const verdict = decideClaim(task({ status: "in_progress", claimedBy }), {
        actor: "linus",
        now: NOW,
        resolveAssignee: resolveNone,
      });
      assert.equal(verdict.action, CLAIM_ACTIONS.CORRUPT);
      assert.equal(verdict.code, "EXECUTION_STATE_CORRUPT");
    }
  });

  it("only the holder may re-claim between 10 minutes and 6 hours", () => {
    const mine = decideClaim(held({ claimedBy: "linus", heartbeatAt: MID }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(mine.action, CLAIM_ACTIONS.TAKE);
    assert.equal(mine.reclaim, true);
    assert.notEqual(mine.steal, true, "a holder's own re-claim is not an audited steal");

    const theirs = decideClaim(held({ heartbeatAt: MID }), { actor: "linus", now: NOW, resolveAssignee: resolveNone });
    assert.equal(theirs.action, CLAIM_ACTIONS.CONFLICT);
    assert.equal(theirs.code, "EXECUTION_ACTIVE");

    // Inside the holder-only window the *holder* is still the gate, even for the
    // card's own assignee: the route does not override a live claim early.
    const assigned = decideClaim(held({ assigneeId: "dict-linus", claimedBy: "jobs", heartbeatAt: MID }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveLinus,
    });
    assert.equal(assigned.action, CLAIM_ACTIONS.CONFLICT);
    assert.equal(assigned.code, "EXECUTION_ACTIVE");
  });

  it("refuses cross-platform reuse and <=6h reclaim by the same role when claimedKind differs (ADR 0049)", () => {
    // Case 1: generic assigneeKind="agent", fresh heartbeat held by claude/Linus -> codex/Linus conflicts.
    const genericFresh = decideClaim(
      held({ assigneeId: "dict-linus", assigneeKind: "agent", claimedBy: "dict-linus", claimedKind: "claude", heartbeatAt: FRESH }),
      { actor: "dict-linus", actorKind: "codex", now: NOW, resolveAssignee: resolveLinus, describeHolder: () => "Linus" },
    );
    assert.equal(genericFresh.action, CLAIM_ACTIONS.CONFLICT);
    assert.equal(genericFresh.code, "EXECUTION_ACTIVE");
    assert.match(genericFresh.reason, /claude/);

    // Case 2: pinned assigneeKind="claude", fresh heartbeat held by claude/Linus -> codex/Linus conflicts.
    const pinnedFresh = decideClaim(
      held({ assigneeId: "dict-linus", assigneeKind: "claude", claimedBy: "dict-linus", claimedKind: "claude", heartbeatAt: FRESH }),
      { actor: "dict-linus", actorKind: "codex", now: NOW, resolveAssignee: resolveLinus, describeHolder: () => "Linus" },
    );
    assert.equal(pinnedFresh.action, CLAIM_ACTIONS.CONFLICT);
    assert.equal(pinnedFresh.code, "EXECUTION_ACTIVE");

    // Case 3: pinned or generic, mid-stale (10m..6h) held by claude/Linus -> codex/Linus cannot silently reclaim.
    for (const assigneeKind of ["claude", "agent"]) {
      const midConflict = decideClaim(
        held({ assigneeId: "dict-linus", assigneeKind, claimedBy: "dict-linus", claimedKind: "claude", heartbeatAt: MID }),
        { actor: "dict-linus", actorKind: "codex", now: NOW, resolveAssignee: resolveLinus, describeHolder: () => "Linus" },
      );
      assert.equal(midConflict.action, CLAIM_ACTIONS.CONFLICT, assigneeKind);
      assert.equal(midConflict.code, "EXECUTION_ACTIVE", assigneeKind);
      assert.match(midConflict.reason, /claude/);
    }

    // Same platform (case-insensitive) still reuses fresh and re-claims mid-stale normally.
    const sameFresh = decideClaim(
      held({ assigneeId: "dict-linus", assigneeKind: "agent", claimedBy: "dict-linus", claimedKind: "claude", heartbeatAt: FRESH }),
      { actor: "dict-linus", actorKind: "CLAUDE", now: NOW, resolveAssignee: resolveLinus },
    );
    assert.equal(sameFresh.action, CLAIM_ACTIONS.REUSE);
    assert.equal(sameFresh.code, null);

    const sameMid = decideClaim(
      held({ assigneeId: "dict-linus", assigneeKind: "claude", claimedBy: "dict-linus", claimedKind: "claude", heartbeatAt: MID }),
      { actor: "dict-linus", actorKind: "claude", now: NOW, resolveAssignee: resolveLinus },
    );
    assert.equal(sameMid.action, CLAIM_ACTIONS.TAKE);
    assert.equal(sameMid.reclaim, true);
    assert.equal(sameMid.steal, undefined);

    // Omitted claimedKind or actorKind stays backward-compatible with legacy callers.
    const legacyNoClaimedKind = decideClaim(
      held({ claimedBy: "dict-linus", claimedKind: null, heartbeatAt: FRESH }),
      { actor: "dict-linus", actorKind: "codex", now: NOW, resolveAssignee: resolveNone },
    );
    assert.equal(legacyNoClaimedKind.action, CLAIM_ACTIONS.REUSE);
  });

  it("lets the assignee take its own rotten claim back, without an override", () => {
    const verdict = decideClaim(held({ assigneeId: "dict-linus", heartbeatAt: VERY_STALE }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveLinus,
    });
    assert.equal(verdict.action, CLAIM_ACTIONS.TAKE);
    assert.equal(verdict.reclaim, true);
    assert.equal(verdict.steal, true, "the takeover is still audited");
    assert.equal(verdict.override, undefined, "the assignee is not overriding the route");
    assert.equal(verdict.stolenFrom, "elon");
    assert.match(verdict.reason, /stale/);
  });

  it("refuses a non-assignee stale takeover without an explicit, reasoned override", () => {
    const verdict = decideClaim(held({ assigneeId: "dict-linus", heartbeatAt: VERY_STALE }), {
      actor: "elon",
      now: NOW,
      resolveAssignee: resolveLinus,
    });
    assert.equal(verdict.action, CLAIM_ACTIONS.INVALID);
    assert.equal(verdict.code, "not_assignee");
    assert.match(verdict.reason, /--allow-steal/);
  });

  it("lets a non-assignee take over past six hours with --allow-steal, and marks the override", () => {
    const verdict = decideClaim(held({ assigneeId: "dict-linus", heartbeatAt: VERY_STALE }), {
      actor: "elon",
      now: NOW,
      allowSteal: true,
      resolveAssignee: resolveLinus,
    });
    assert.equal(verdict.action, CLAIM_ACTIONS.TAKE);
    assert.equal(verdict.reclaim, true);
    assert.equal(verdict.steal, true);
    assert.equal(verdict.override, true, "a non-assignee takeover is an override of the route");
    assert.equal(verdict.assignedTo, "Linus", "the change comment can name the assignee");
    assert.equal(verdict.stolenFrom, "elon");
  });

  it("keeps the unassigned pool open past six hours", () => {
    const verdict = decideClaim(held({ heartbeatAt: VERY_STALE }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(verdict.action, CLAIM_ACTIONS.TAKE);
    assert.equal(verdict.reclaim, true);
    assert.equal(verdict.steal, true);
    assert.equal(verdict.stolenFrom, "elon");
    assert.equal(verdict.override, undefined, "there is no route to override");
  });

  it("pins the 6-hour boundary: inclusive for the holder-only window, then the route decides", () => {
    // Exactly CLAIM_STALE_ANY_MS old: still inside the holder-only window, so a
    // non-holder is refused with EXECUTION_ACTIVE — not not_assignee.
    const atEdge = decideClaim(held({ heartbeatAt: AT_SIX_HOURS }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(atEdge.action, CLAIM_ACTIONS.CONFLICT, "the 6h window is inclusive at exactly CLAIM_STALE_ANY_MS");
    assert.equal(atEdge.code, "EXECUTION_ACTIVE");

    // One millisecond past it: the claim has rotted. An unassigned card is the
    // open pool, so anyone may take it.
    const justPast = decideClaim(held({ heartbeatAt: JUST_PAST_SIX_HOURS }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(justPast.action, CLAIM_ACTIONS.TAKE);
    assert.equal(justPast.steal, true);
    assert.equal(justPast.stolenFrom, "elon");
  });

  it("treats a holder with no heartbeat as rotted, and applies the same assignee gate", () => {
    // A card in_progress whose holder left no heartbeat at all: the claim is not
    // a claim — the takeover is audited like any >6h rotted claim. The *route*
    // still decides who may take it.
    for (const heartbeatAt of [null, undefined, ""]) {
      const open = decideClaim(held({ heartbeatAt }), {
        actor: "linus",
        now: NOW,
        resolveAssignee: resolveNone,
      });
      assert.equal(open.action, CLAIM_ACTIONS.TAKE, `heartbeatAt=${String(heartbeatAt)}`);
      assert.equal(open.steal, true, "no heartbeat ⇒ the claim is not a claim");
      assert.equal(open.stolenFrom, "elon");

      const refused = decideClaim(held({ assigneeId: "dict-linus", heartbeatAt }), {
        actor: "elon",
        now: NOW,
        resolveAssignee: resolveLinus,
      });
      assert.equal(refused.action, CLAIM_ACTIONS.INVALID, `heartbeatAt=${String(heartbeatAt)}`);
      assert.equal(refused.code, "not_assignee");
    }
  });

  it("honours the freshness window the caller passes", () => {
    const atEdge = decideClaim(task({ status: "in_progress", claimedBy: "elon", heartbeatAt: AT_THE_EDGE }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(atEdge.action, CLAIM_ACTIONS.CONFLICT, "the window is inclusive at exactly HEARTBEAT_FRESH_MS");

    const wider = decideClaim(held({ heartbeatAt: MID }), {
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
      freshMs: 24 * 60 * 60 * 1000,
    });
    assert.equal(wider.action, CLAIM_ACTIONS.CONFLICT, "a longer window makes the same heartbeat fresh");
  });
});

describe("domain/claim — the throw and the race explainer", () => {
  it("assertClaimable passes for a take and throws with the right code otherwise", () => {
    assert.equal(
      assertClaimable(task(), { actor: "linus", now: NOW, resolveAssignee: resolveNone }).action,
      CLAIM_ACTIONS.TAKE,
    );

    assert.throws(
      () =>
        assertClaimable(task({ status: "in_progress", claimedBy: "elon", heartbeatAt: FRESH }), {
          actor: "linus",
          now: NOW,
          resolveAssignee: resolveNone,
        }),
      (err) => {
        assert.ok(err instanceof DomainError);
        assert.equal(err.code, "EXECUTION_ACTIVE");
        assert.equal(err.http, 409);
        assert.equal(err.details.claimedBy, "elon");
        assert.equal(err.details.actor, "linus");
        return true;
      },
    );
    assert.throws(
      () =>
        assertClaimable(task({ status: "in_progress" }), { actor: "linus", now: NOW, resolveAssignee: resolveNone }),
      (err) => err.code === "EXECUTION_STATE_CORRUPT" && err.http === 500,
    );
    assert.throws(
      () => assertClaimable(task({ status: "done" }), { actor: "linus", now: NOW, resolveAssignee: resolveNone }),
      (err) => err.code === "INVALID_TRANSITION",
    );
  });

  it("throws not_assignee with the --allow-steal hint for somebody else's card", () => {
    assert.throws(
      () =>
        assertClaimable(task({ assigneeId: "dict-linus" }), {
          actor: "elon",
          now: NOW,
          resolveAssignee: resolveLinus,
        }),
      (err) => {
        assert.ok(err instanceof DomainError);
        assert.equal(err.code, "not_assignee");
        assert.equal(err.http, 409);
        assert.equal(err.details.assignee, "dict-linus");
        assert.match(err.hint.fix, /taskctl issue claim .*--allow-steal --reason/);
        return true;
      },
    );
  });

  it("throws not_claimable for an epic", () => {
    assert.throws(
      () => assertClaimable(task({ kind: "epic" }), { actor: "linus", now: NOW, resolveAssignee: resolveNone }),
      (err) => err.code === "not_claimable" && err.http === 409,
    );
  });

  it("explains a lost CAS by re-reading the row (I1)", () => {
    const before = task();

    const gone = explainLostClaim({ before, after: null, actor: "linus", now: NOW, resolveAssignee: resolveNone });
    assert.equal(gone.code, "NOT_FOUND");
    assert.equal(gone.http, 404);

    const raced = explainLostClaim({
      before,
      after: task({ status: "in_progress", claimedBy: "elon", heartbeatAt: FRESH }),
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(raced.code, "EXECUTION_ACTIVE");
    assert.match(raced.message, /lost the claim race/);

    const versioned = explainLostClaim({
      before,
      after: task({ status: "todo", version: 4 }),
      actor: "linus",
      now: NOW,
      ifVersion: 1,
      resolveAssignee: resolveNone,
    });
    assert.equal(versioned.code, "VERSION_CONFLICT");
    assert.deepEqual(versioned.details, { taskId: "task-1", currentVersion: 4, expectedVersion: 1 });

    const unexplained = explainLostClaim({
      before,
      after: task({ status: "todo" }),
      actor: "linus",
      now: NOW,
      resolveAssignee: resolveNone,
    });
    assert.equal(unexplained.code, "CLAIM_LOST");
  });

  it("prefers the version conflict over the claim story when both changed", () => {
    const verdict = explainLostClaim({
      before: task(),
      after: task({ status: "in_progress", claimedBy: "elon", heartbeatAt: FRESH, version: 9 }),
      actor: "linus",
      now: NOW,
      ifVersion: 2,
      resolveAssignee: resolveNone,
    });
    assert.equal(verdict.code, "VERSION_CONFLICT");
  });
});
