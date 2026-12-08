/**
 * Claim policy (I1/I2) as a pure decision.
 *
 * The CAS itself lives in SQL (`repositories/tasks.mjs#claimCas` /
 * `stealStaleClaim`): one `UPDATE … WHERE … version=?`, and the winner is
 * whoever's statement reports a changed row. What is decided *here* is what to
 * do about the three observable outcomes — because "0 rows changed" is not an
 * error message.
 *
 * T-20261009-230500-claimassignee added the **execution-side routing lock**: a
 * card carries two different people. `assignee` is the routing/responsibility
 * (who the card belongs to); `claimed_by` is the execution lock (who is doing
 * it now). Normally they are the same person. Claiming — `todo → in_progress` —
 * is only allowed when they *are*, unless one of two audited exceptions applies:
 *
 *   * an **unassigned** card (`assigneeId == null`) is an open pool — there is
 *     nobody to be "not the assignee" of, so any actor may take it;
 *   * `--allow-steal --reason "<why>"` explicitly overrides the routing lock.
 *
 * Re-claiming an `in_progress` card is governed by heartbeat age:
 *
 *   * `≤ 10min` (fresh): the holder reuses it; anyone else is blocked (409);
 *   * `10min … 6h`: only the **holder** may re-claim it;
 *   * `> 6h` (or no heartbeat at all): the claim has rotted, but the **route**
 *     has not. The assignee takes its own card back (an audited `steal: true`);
 *     anybody else is overriding the route and needs `--allow-steal --reason`
 *     like any other takeover (`steal: true`, `override: true`).
 *
 * An `epic` is a grouping card and is never claimable — the gate refuses it
 * here, so no path may claim it, and the automatic candidate read also withholds
 * it. `backlog` is not claimable either — only `todo` is (the state machine's
 * `isClaimable`).
 *
 * Pure: no `node:` specifiers, no clock — callers pass `now` and inject the
 * `resolveAssignee` lookup, so this stays testable without a database.
 */

import { CLAIM_STALE_ANY_MS, HEARTBEAT_FRESH_MS, HUMAN_KIND } from "../../foundation/constants.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { norm } from "../../foundation/norm.mjs";
import { isContainerKind, STATUS, TASK_KIND } from "./enums.mjs";
import { isClaimable } from "./status.mjs";

/**
 * The kinds an **automatic** candidate read must not offer an agent.
 *
 *   * `epic` / `evolution` — containers, not units of work (their refusal at
 *     the claim gate is the second half of the same rule).
 */
export const AUTO_CLAIM_EXCLUDED_KINDS = Object.freeze([TASK_KIND.EPIC, TASK_KIND.EVOLUTION]);

/**
 * May an automatic candidate read offer this card?
 *
 * @param {string} kind a Task DTO's `kind`
 * @returns {boolean}
 */
export function isAutoClaimableKind(kind) {
  return !AUTO_CLAIM_EXCLUDED_KINDS.includes(kind);
}

/** What `decideClaim` can conclude. */
export const CLAIM_ACTIONS = Object.freeze({
  TAKE: "take",
  REUSE: "reuse",
  CONFLICT: "conflict",
  CORRUPT: "corrupt",
  INVALID: "invalid",
});

/** Normalized non-empty kind string, or `null`. */
function normalizedKind(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed === "" ? null : trimmed;
}

/**
 * Does a card's `assigneeKind` lock claims to a concrete agent platform?
 *
 * `null`/empty (unset), `"agent"` (generic multi-platform routing, ADR 0041 /
 * ADR 0050) and `HUMAN_KIND` (`"human"`) are not platform locks; any other
 * concrete platform slug (`claude`, `codex`, `pi`, `antigravity`, …) requires
 * the claimant's `actorKind` to match unless explicitly overridden via
 * `--allow-steal --reason`.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isConcretePlatformKind(value) {
  const slug = normalizedKind(value);
  return slug !== null && slug !== "agent" && slug !== HUMAN_KIND;
}

/** Does `actorKind` satisfy the card's `assigneeKind` platform gate? */
function assigneeKindMatches(assigneeKind, actorKind) {
  if (!isConcretePlatformKind(assigneeKind)) return true;
  const actual = normalizedKind(actorKind);
  return actual !== null && actual === normalizedKind(assigneeKind);
}

/**
 * Is `(actor, actorKind)` the same executing holder as `(task.claimedBy, task.claimedKind)`?
 *
 * Under three-layer decoupling (ADR 0050), two platforms carrying the same role
 * share one `actors.id`. Inside the fresh (`<= freshMs`) and holder-only
 * (`<= CLAIM_STALE_ANY_MS`) windows, a different platform is a concurrent
 * execution attempt and must conflict with `EXECUTION_ACTIVE`. When either side
 * omits its kind (legacy unit tests or pre-kind fixtures), actor identity alone
 * remains the check.
 */
function isSameClaimHolder(task, actor, actorKind) {
  if (task.claimedBy !== actor) return false;
  const heldKind = normalizedKind(task.claimedKind);
  const callerKind = normalizedKind(actorKind);
  if (heldKind !== null && callerKind !== null && heldKind !== callerKind) return false;
  return true;
}

/** Does `actorId` match the card's assignee identity (ignoring platform lock)? */
function matchesAssigneeIdentity(task, actorId, resolveAssignee) {
  const assigneeId = task.assigneeId;
  if (assigneeId === null || assigneeId === undefined || assigneeId === "") return true;
  const entry = typeof resolveAssignee === "function" ? resolveAssignee(task) : null;
  if (entry === null || entry === undefined) return true; // dangling ⇒ open pool
  const actorKey = identityKey(actorId);
  if (actorKey === null) return false;
  return (
    identityKey(entry.id) === actorKey ||
    identityKey(entry.displayName) === actorKey ||
    identityKey(entry.normalizedName) === actorKey
  );
}

/**
 * Is `actorId` (on `actorKind`) the card's assignee?
 *
 * The assignee is the dictionary entry for `task.assigneeId`; the caller injects
 * the lookup (`resolveAssignee(task)`) so this stays pure. Comparison is by the
 * project's one identity rule (`norm`): NFKC, whitespace removed, case folded —
 * so `linus`, `Linus` and ` L I N U S ` are one person, and the dictionary id or
 * display name resolve the same entry.
 *
 * When `task.assigneeKind` names a concrete agent platform (non-`null`, not
 * `"agent"`, not `"human"`), `actorKind` must also match it (ADR 0050). When
 * `task.assigneeKind` is `"agent"` (generic routing), any concrete agent
 * platform carrying the matching role qualifies.
 *
 * An **unassigned** card (no `assigneeId`, or a dangling reference) returns
 * `true` for everyone: there is no route to violate, so the card is an open
 * pool. This is what lets the eight-way contention race claim an unassigned card.
 *
 * @param {object} task a Task DTO
 * @param {string} actorId
 * @param {((task: object) => object|null)|null} [resolveAssignee]
 * @param {string|null|undefined} [actorKind]
 * @returns {boolean}
 */
export function isAssignee(task, actorId, resolveAssignee, actorKind) {
  if (!matchesAssigneeIdentity(task, actorId, resolveAssignee)) return false;
  if (task.assigneeId === null || task.assigneeId === undefined || task.assigneeId === "") return true;
  const entry = typeof resolveAssignee === "function" ? resolveAssignee(task) : null;
  if (entry === null || entry === undefined) return true; // dangling ⇒ open pool
  return assigneeKindMatches(task.assigneeKind, actorKind);
}

/** `norm`, wrapped so an empty/blank value is a miss rather than a throw. */
function identityKey(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    return norm(value);
  } catch {
    return null;
  }
}

/**
 * How a holder is *named* in a message.
 *
 * Since `0020` `task.claimedBy` is an actor **id**, so a reason string that
 * interpolated it used to read a uuid. The caller — which has the dictionary —
 * injects `describeHolder` to turn that id back into a person; this function
 * stays pure, and with no resolver the id stands in (the same "the id is its own
 * name" fallback the wire's `actorRef` uses). Exported so the repository's
 * `setHeartbeat` refusal (`repositories/tasks.mjs`), which has the same problem a
 * layer down, names a holder the **same** way — one implementation, not two.
 *
 * @param {string|null|undefined} holder a `task.claimedBy` value
 * @param {((id: string) => string|null|undefined)|undefined} describeHolder
 */
export function holderLabel(holder, describeHolder) {
  if (typeof describeHolder !== "function") return holder;
  const name = describeHolder(/** @type {string} */ (holder));
  return name === undefined || name === null || name === "" ? holder : name;
}

/**
 * The designed, unowned container state: a container in `in_progress` with
 * nobody holding it. `commands/rollup.mjs#startContainer` moves a container there when
 * a child enters the work — it is a **system** move, not a claim, so
 * `claimed_by` stays NULL.
 *
 * The distinction is load-bearing: `in_progress` with no holder is I2
 * corruption for a **work card**, and the service reports it as
 * `EXECUTION_STATE_CORRUPT`. A container is never anybody's work card, so the
 * same row shape is its designed state. Both the command-layer pre-check and
 * the repository's zero-row explainer read this one predicate (T-20261018-060214).
 *
 * @param {{kind?: string, status?: string, claimedBy?: unknown}} task
 * @returns {boolean}
 */
export function isUnownedContainer(task) {
  return (
    isContainerKind(task?.kind) &&
    task.status === STATUS.IN_PROGRESS &&
    (task.claimedBy === null || task.claimedBy === undefined || task.claimedBy === "")
  );
}

/** Heartbeat age in ms, or `null` when there is no usable heartbeat. */
function heartbeatAgeMs(task, now) {
  const at = task.heartbeatAt;
  if (at === null || at === undefined || at === "") return null;
  const age = new Date(now).getTime() - new Date(at).getTime();
  return Number.isFinite(age) && age >= 0 ? age : null;
}

/**
 * @param {object} task a Task DTO
 * @param {{actor: string, actorKind?: string|null, now: string, freshMs?: number, allowSteal?: boolean, resolveAssignee?: ((task: object) => object|null)|null, describeHolder?: ((id: string) => string|null|undefined)}} options
 * @returns {{action: string, code: string|null, reason?: string, reclaim?: boolean, steal?: boolean, stolenFrom?: string, override?: boolean, assignedTo?: string}}
 */
export function decideClaim(task, options) {
  const {
    actor,
    actorKind,
    now,
    freshMs = HEARTBEAT_FRESH_MS,
    allowSteal = false,
    resolveAssignee = null,
    describeHolder = undefined,
  } = options;

  // A container (`epic` or `evolution`) is a grouping card and is never
  // claimable, **in any status**. The check comes before the `in_progress`
  // branch on purpose: the container auto-start (`rollup.mjs#startContainer`)
  // puts a container in `in_progress` with `claimed_by = NULL` by design, and
  // the I2 corrupt report is about a *work* card that lost its holder — an
  // unowned container is not that.
  if (isContainerKind(task.kind)) {
    return {
      action: CLAIM_ACTIONS.INVALID,
      code: ERROR_CODE.not_claimable,
      reason: `a ${task.kind} is a grouping card and cannot be claimed`,
    };
  }

  if (task.status === STATUS.IN_PROGRESS) {
    const holder = task.claimedBy;
    if (holder === null || holder === undefined || holder === "") {
      return {
        action: CLAIM_ACTIONS.CORRUPT,
        code: ERROR_CODE.EXECUTION_STATE_CORRUPT,
        reason: "task is in_progress but nobody claims it",
      };
    }
    // The comparisons stay on the raw value (an id since 0020); only the message
    // names the holder, so `.reason` reads a person rather than a uuid. Under
    // ADR 0050 two platforms running the same role share one actor id, so the
    // holder check compares `(claimedBy, claimedKind)` together.
    const holderName = holderLabel(holder, describeHolder);
    const sameHolder = isSameClaimHolder(task, actor, actorKind);
    const heldKind = normalizedKind(task.claimedKind);
    const holderDisplay =
      holder === actor && !sameHolder && heldKind !== null ? `${holderName} (${heldKind})` : holderName;
    const age = heartbeatAgeMs(task, now);
    if (age !== null && age <= freshMs) {
      if (sameHolder) {
        return { action: CLAIM_ACTIONS.REUSE, code: null, reason: "the same actor already holds a fresh claim" };
      }
      return {
        action: CLAIM_ACTIONS.CONFLICT,
        code: ERROR_CODE.EXECUTION_ACTIVE,
        reason: `${holderDisplay} holds a fresh claim (heartbeat ${task.heartbeatAt})`,
      };
    }
    if (age !== null && age <= CLAIM_STALE_ANY_MS) {
      // Past fresh but not yet rotted: the lock has loosened for its holder
      // only. Re-claiming resets the lock (`reclaim`), and is not an audited
      // steal because the same person on the same platform keeps it.
      if (sameHolder) {
        return {
          action: CLAIM_ACTIONS.TAKE,
          code: null,
          reason: "re-claiming a claim that went stale for its holder",
          reclaim: true,
        };
      }
      return {
        action: CLAIM_ACTIONS.CONFLICT,
        code: ERROR_CODE.EXECUTION_ACTIVE,
        reason: `${holderDisplay} still holds this task; only they may re-claim it within 6 hours`,
      };
    }
    // Older than six hours — or no heartbeat at all: the claim is not a claim,
    // but the **assignment** still is. The card's own assignee recovers it; any
    // other actor is overriding the route and needs the same audited
    // `--allow-steal --reason` a first claim does (ADR 0015 / ADR 0050).
    const ownCard = isAssignee(task, actor, resolveAssignee, actorKind);
    if (!ownCard && allowSteal !== true) {
      const platformMismatch =
        matchesAssigneeIdentity(task, actor, resolveAssignee) &&
        isConcretePlatformKind(task.assigneeKind);
      return {
        action: CLAIM_ACTIONS.INVALID,
        code: ERROR_CODE.not_assignee,
        reason: platformMismatch
          ? `pinned to assignee platform ${task.assigneeKind}; a cross-platform stale takeover needs --allow-steal --reason`
          : "assigned to someone else; a stale takeover needs --allow-steal --reason",
      };
    }
    const assigneeEntry = typeof resolveAssignee === "function" ? resolveAssignee(task) : null;
    return {
      action: CLAIM_ACTIONS.TAKE,
      code: null,
      reason: `previous claim by ${holderName} went stale`,
      reclaim: true,
      steal: true,
      stolenFrom: holder,
      ...(ownCard
        ? {}
        : {
            override: true,
            assignedTo: assigneeEntry?.displayName ?? task.assigneeId,
          }),
    };
  }

  if (isClaimable(task.status)) {
    if (isAssignee(task, actor, resolveAssignee, actorKind)) {
      return { action: CLAIM_ACTIONS.TAKE, code: null };
    }
    if (allowSteal === true) {
      const entry = typeof resolveAssignee === "function" ? resolveAssignee(task) : null;
      return {
        action: CLAIM_ACTIONS.TAKE,
        code: null,
        reason: "claimed by an explicit, audited --allow-steal",
        steal: true,
        stolenFrom: entry?.displayName ?? task.assigneeId,
      };
    }
    const platformMismatch =
      matchesAssigneeIdentity(task, actor, resolveAssignee) &&
      isConcretePlatformKind(task.assigneeKind);
    return {
      action: CLAIM_ACTIONS.INVALID,
      code: ERROR_CODE.not_assignee,
      reason: platformMismatch
        ? `this task is pinned to assignee platform ${task.assigneeKind}; only ${task.assigneeKind} may claim it`
        : "this task is assigned to somebody else; only the assignee may claim it",
    };
  }

  return {
    action: CLAIM_ACTIONS.INVALID,
    code: ERROR_CODE.INVALID_TRANSITION,
    reason: `only todo tasks can be claimed, this one is ${task.status}`,
  };
}

/**
 * The same decision, as a throw.
 *
 * @param {object} task
 * @param {{actor: string, now: string, freshMs?: number, allowSteal?: boolean, resolveAssignee?: ((task: object) => object|null)|null, describeHolder?: ((id: string) => string|null|undefined)}} options
 * @throws {DomainError} EXECUTION_STATE_CORRUPT / EXECUTION_ACTIVE / not_assignee / not_claimable / INVALID_TRANSITION
 */
export function assertClaimable(task, options) {
  const verdict = decideClaim(task, options);
  if (verdict.code === null) return verdict;

  const ref = task.identifier ?? task.id;
  throw new DomainError(verdict.code, {
    message: `${ref}: ${verdict.reason}`,
    details: {
      taskId: task.id,
      status: task.status,
      kind: task.kind ?? null,
      claimedBy: task.claimedBy ?? null,
      heartbeatAt: task.heartbeatAt ?? null,
      actor: options.actor,
      ...(verdict.code === ERROR_CODE.not_assignee
        ? {
            assignee: task.assigneeId ?? null,
            ...(isConcretePlatformKind(task.assigneeKind)
              ? { assigneeKind: task.assigneeKind, actorKind: options.actorKind ?? null }
              : {}),
          }
        : {}),
    },
    // A repair command names the actual card, the way the report gate's does.
    ...(verdict.code === ERROR_CODE.not_assignee
      ? { hint: { fix: `taskctl issue claim ${ref} --allow-steal --reason "<why>"` } }
      : {}),
  });
}

/**
 * How a 0-row CAS is explained, once the current row has been re-read inside
 * the same transaction.
 *
 * @param {{before: object, after: object|null, actor: string, now: string, ifVersion?: number, freshMs?: number, allowSteal?: boolean, resolveAssignee?: ((task: object) => object|null)|null, describeHolder?: ((id: string) => string|null|undefined)}} input
 */
export function explainLostClaim(input) {
  const { before, after, actor, actorKind, now, ifVersion, freshMs, allowSteal, resolveAssignee, describeHolder } = input;

  if (after === null || after === undefined) {
    return new DomainError(ERROR_CODE.NOT_FOUND, {
      message: "task disappeared while claiming it",
      details: { taskId: before.id },
    });
  }
  if (ifVersion !== undefined && after.version !== ifVersion) {
    return new DomainError(ERROR_CODE.VERSION_CONFLICT, {
      message: `task changed under us (version ${after.version}, expected ${ifVersion})`,
      details: { taskId: after.id, currentVersion: after.version, expectedVersion: ifVersion },
    });
  }
  const verdict = decideClaim(after, { actor, actorKind, now, freshMs, allowSteal, resolveAssignee, describeHolder });
  if (verdict.code !== null) {
    return new DomainError(verdict.code, {
      message: `${after.identifier ?? after.id}: lost the claim race (${verdict.reason})`,
      details: { taskId: after.id, status: after.status, claimedBy: after.claimedBy ?? null },
    });
  }
  return new DomainError(ERROR_CODE.CLAIM_LOST, {
    message: `${after.identifier ?? after.id}: the claim was taken concurrently`,
    details: { taskId: after.id, status: after.status },
  });
}
