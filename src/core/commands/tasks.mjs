/**
 * Task use-cases: create, update, claim, heartbeat, move, archive, list.
 *
 * Every command here is one transaction containing, in order:
 *   1. the domain checks (so a refusal costs nothing),
 *   2. the write,
 *   3. exactly one `task_activities` row describing it.
 *
 * `moveStatus` is where the delivery gate bites: `→ in_review` without a report
 * for the current round raises 422 with the command that fixes it. The result
 * is the same whether the refusal comes from here or from the trigger.
 */

import { DomainError, ERROR_CODE, isDomainError } from "../../foundation/errors.mjs";
import {
  ACCEPTANCE_AUTHOR_MAX_ITEMS,
  ACCEPTANCE_MAX_ITEMS,
  CLAIM_STALE_ANY_MS,
  CLAIM_STALE_SAME_MS,
  DIRECTOR_ACTOR_ID,
  HEARTBEAT_FRESH_MS,
  HEARTBEAT_WAITING_META_KEY,
  HEARTBEAT_WAITING_REASON_META_KEY,
  HEARTBEAT_WAITING_SINCE_META_KEY,
  HUMAN_KIND,
  TASK_LIST_DEFAULT_LIMIT,
  UNKNOWN_VALUE,
} from "../../foundation/constants.mjs";
import {
  ACCEPTANCE_MODE,
  ACTIVITY_EVENT,
  BLOCKED_REASON,
  COMMENT_KIND,
  DICTIONARY_KIND,
  HEARTBEAT_WAITING_VALUES,
  PROJECT_STATUS,
} from "../../foundation/board-vocabulary.mjs";
import { reviewIdentityOf } from "../../foundation/review-identity.mjs";
import { orderTasks, taskOrderDebugEntry } from "../../foundation/task-order.mjs";
import {
  assertClaimable,
  decideClaim,
  explainLostClaim,
  isAutoClaimableKind,
  isUnownedContainer,
} from "../domain/claim.mjs";
import {
  assertCreationGate,
  assertDeliveryGate,
  assertWaiverRequest,
  checkDeliveryGate,
  WAIVER_MIN_REASON_CHARS,
} from "../domain/delivery-gate.mjs";
import {
  bumpsDeliveryRound,
  isReopen,
  isTerminalStatus,
  transitionPolicyFor,
} from "../domain/status.mjs";
import { acceptanceKey, normalizeAcceptanceList } from "../domain/acceptance.mjs";
import {
  assertCardAcceptance,
  cardAcceptanceOf,
  resolveCardAcceptance,
} from "../domain/acceptance-mode.mjs";
import {
  assertAwaitingReason,
  isAnsweredAfter,
  latestQuestion,
} from "../domain/awaiting.mjs";
import { normalizeBlockedReason } from "../domain/blocked-reason.mjs";
import { CREATABLE_KINDS, STATUS, TASK_KIND } from "../domain/enums.mjs";
import {
  EVOLUTION_CRITERIA_APPEND_MAX,
  appendEvolutionCriteria,
  applyCriterionCommands,
  buildEvolution,
  evolutionCriteriaOf,
  evolutionIsFrozen,
  freezeEvolution,
  normalizeCriterionCommands,
  normalizeEvolutionCriteria,
  withEvolutionGoal,
  withEvolutionMaxRounds,
  withEvolutionSliceRounds,
} from "../domain/evolution.mjs";
import { hasIdemDiscriminator, idemKey, idemSource, normalizeIdem } from "../domain/idem.mjs";
import { isArchivable, normalizeTaskCreate, normalizeTaskUpdate } from "../domain/task.mjs";
import { assertContainerChildPromotionAllowed, assertEpicDowngradeAllowed } from "../domain/relation.mjs";
import { normalizeLabelName } from "../domain/labels.mjs";
import { normalizeName } from "../domain/dictionary.mjs";
import { transaction } from "../storage/unit-of-work.mjs";
import {
  assertAcceptance,
  assertAcceptanceCoverage,
  assertChildrenTerminal,
  assertDeliveryCommitAnchor,
  assertReviewReady,
  currentRoundReviews,
} from "./acceptance.mjs";
import { actorOf, BOARD_ACTOR } from "./context.mjs";
import { SETTLE_OUTCOMES } from "./tasks-input.mjs";
import { addComment } from "./comments.mjs";
import { resolveActorId, resolveAssignment } from "./dictionary.mjs";
import { resolveLabels } from "./labels.mjs";
import { advanceContainerForChild, hasChildStarted, startContainerForChild } from "./rollup.mjs";

/** The create fields that carry an evolution's frozen brief. */
const EVOLUTION_CREATE_FIELDS = Object.freeze([
  "goal",
  "criterion",
  "criterionCommands",
  "maxRounds",
]);

/**
 * The evolution brief is the human's decision (ADR 0027, G1). An agent that
 * supplies any of it is refused here, before the builder trims or bounds it —
 * the refusal names the field and the repair, because "propose it to a person"
 * is the whole rule.
 *
 * The one agent-written shape is the **intake draft** (§5.1): a `backlog` card
 * carrying `meta.intake_request`, whose goal and criteria are the person's own
 * words and whose safety cap stays unwritten. It cannot execute until a person
 * confirms and the freeze is stamped, so G1 is still the person's to give.
 */
function assertHumanEvolutionDecision(actor, input, { intakeDraft = false } = {}) {
  const given = EVOLUTION_CREATE_FIELDS.filter((key) => input[key] !== undefined);
  if (given.length === 0) return; // `buildEvolution` then refuses the missing goal
  if (actor.kind === HUMAN_KIND) return;
  // An intake draft may carry the person's own goal and criteria, never the
  // safety cap or a command: those are not words a draft can quote, and a
  // command is frozen by a person or not at all.
  if (intakeDraft && !given.includes("maxRounds") && !given.includes("criterionCommands")) return;
  throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message: "an evolution's goal, criteria, evaluation commands and safety cap are a human decision",
    details: { field: given[0], actorKind: actor.kind, actorId: actor.id },
    hint: {
      fix:
        "ask a person to create the card with --goal/--criterion/--criterion-command/--max-rounds, " +
        "or file an intake request",
    },
  });
}

/** The one agent-writable evolution create: an unfrozen draft from an intake. */
function intakeRequestOf(input) {
  const value = input.meta?.intake_request;
  return value === undefined || value === null ? "" : String(value).trim();
}

/**
 * Who freezes a draft, and on what authority (ADR 0027 §5.1).
 *
 * A person's own act is the decision. A director writes the stamp the person
 * already gave on the card: the newest human `confirm` that follows the newest
 * `confirm_request`. Anything else — no request, no confirm, a confirm before
 * the request — is refused, so an unconfirmed draft can never be frozen by an
 * agent.
 */
function freezeStampFor(ctx, task, actor, now) {
  if (actor.kind === HUMAN_KIND) return { frozenBy: actor.id, frozenAt: now };
  const trail = ctx.repos.comments.list({ taskId: task.id, limit: 10_000 });
  const requestAt = trail.findLastIndex((comment) => comment.kind === COMMENT_KIND.CONFIRM_REQUEST);
  const confirm =
    requestAt < 0
      ? undefined
      : trail
          .slice(requestAt + 1)
          .findLast((comment) => comment.kind === COMMENT_KIND.CONFIRM && comment.authorKind === HUMAN_KIND);
  if (confirm === undefined) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `${task.identifier}: an evolution draft is frozen only after a person confirms it`,
      details: {
        taskId: task.id,
        identifier: task.identifier,
        field: "frozen_at",
        hasRequest: requestAt >= 0,
      },
      hint: {
        fix:
          "post a --kind confirm_request comment, then ask a person to confirm; " +
          "the freeze is written after their confirm",
      },
    });
  }
  const person = ctx.repos.dictionary.getById("actor", confirm.authorId);
  return { frozenBy: person?.displayName ?? confirm.authorId, frozenAt: now };
}

/** A non-evolution card carries no brief: refuse the fields rather than drop them. */
function assertNoEvolutionFields(input) {
  const given = EVOLUTION_CREATE_FIELDS.filter((key) => input[key] !== undefined);
  if (given.length === 0) return;
  throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message: "goal, criterion, criterion-command and max-rounds belong to an evolution card",
    details: { field: given[0], kind: input.kind ?? TASK_KIND.TASK },
    hint: { fix: "create the card with --kind evolution" },
  });
}

/**
 * @param {object} ctx
 * @param {{projectId: string, title: string, actor: object, assignee?: string, assigneeKind?: string, reporter?: string, reporterKind?: string, forceCreate?: boolean, idem?: string, allowDup?: boolean, reviewOf?: string, reviewRound?: number, parent?: string, goal?: string, criterion?: string[], maxRounds?: number, [key: string]: unknown}} input
 */
export function createTask(ctx, input) {
  const actor = actorOf(input.actor);
  const now = ctx.now();

  const task = transaction(
    ctx.db,
    () => {
      const project = ctx.repos.projects.get(input.projectId);
      if (project === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, {
          message: `no project ${input.projectId}`,
          details: { field: "projectId", received: input.projectId },
        });
      }

      // Reserve the identifier first: if anything later refuses, the whole
      // transaction (counter included) rolls back, so a serial is never burned.
      const identifier =
        input.identifier ?? ctx.repos.projects.allocateIdentifier(input.projectId).identifier;

      // Validate everything a caller supplied *before* touching the dictionary,
      // so a rejected create cannot leave a stray assignee behind.
      const candidate = normalizeTaskCreate(input, {
        now,
        id: input.id ?? ctx.newId(),
        identifier,
        projectId: input.projectId,
      });

      // The gate's INSERT-shaped half. `createTask` is the single door the HTTP
      // and CLI faces share; refusing here — before any row is written — makes
      // `in_review`/`done` unreachable at creation the same way a reportless
      // `task_move` is refused. It is a JS guard, not a trigger, because the
      // gate belongs to this use-case rather than to every INSERT.
      assertCreationGate({ task: candidate, status: candidate.status });

      // --- the mechanical idempotency guard --------------------------------
      // The *main* gate is an LLM reading the existing non-terminal cards and
      // deciding whether the intent is already covered (see `domain/idem.mjs`
      // and `src/core/README.md`); this key only catches the mechanical
      // duplicate a machine can prove. It is derived *before* the dictionary
      // and label resolvers run, so a re-used create has no side effect at all.
      const assigneeKey = String(input.assigneeId ?? input.assignee ?? "").trim();
      const sourceKey = idemSource({
        reviewOf: input.reviewOf ?? input.meta?.review_of,
        parent: input.parent ?? input.meta?.parent,
      });
      // The card's own `target` — an opaque value now, carried in its meta. It is
      // not a top-level create field: the board no longer owns a project
      // directory, so there is nothing to derive it from.
      const targetKey = String(input.meta?.target ?? "").trim();
      const explicit = normalizeIdem(input.idem);
      const derived = idemKey({
        kind: input.kind ?? TASK_KIND.TASK,
        assignee: assigneeKey,
        source: sourceKey,
        target: targetKey,
      });
      // No discriminator and no explicit key ⇒ no guard: otherwise every generic
      // card would derive `task |  |  | ` and refuse the next one.
      const key =
        explicit ??
        (hasIdemDiscriminator({ assignee: assigneeKey, source: sourceKey, target: targetKey })
          ? derived
          : null);

      if (input.allowDup !== true && key !== null) {
        const existing = ctx.repos.tasks.findByIdemActive(key);
        if (existing !== null) return existing;
      }
      // `--allow-dup` writes NULL: an unkeyed row can never collide, and it does
      // not occupy the key for a later real create.
      candidate.idem = input.allowDup === true ? null : key;

      const dictionaryAudit = [];
      if (input.assignee !== undefined && input.assignee !== null) {
        const resolved = resolveAssignment({ repos: ctx.repos, now }, {
          kind: DICTIONARY_KIND.ASSIGNEE,
          name: input.assignee,
          actorKind: input.assigneeKind ?? "agent",
          forceCreate: input.forceCreate,
        });
        Object.assign(candidate, resolved.patch);
        dictionaryAudit.push(...resolved.audit);
      }
      if (input.reporter !== undefined && input.reporter !== null) {
        const resolved = resolveAssignment({ repos: ctx.repos, now }, {
          kind: DICTIONARY_KIND.REPORTER,
          name: input.reporter,
          actorKind: input.reporterKind ?? HUMAN_KIND,
          forceCreate: input.forceCreate,
        });
        // Both columns, not just the id: `resolveAssignment` carries the kind the
        // reference was made under, and assigning only the id here was how the
        // kind went missing on this path before `0023` put it back on the record.
        Object.assign(candidate, resolved.patch);
        dictionaryAudit.push(...resolved.audit);
      }
      // The creator IS the reporter (0019), so a human's own card names them
      // without being asked. Scoped to `human` on purpose: an agent write must
      // not stamp the human as the filer (see `transport/actor.mjs`), and the
      // loop's cards (`system`) have no person behind them. An explicit reporter
      // — by name or by id — always wins. Identity, not a search: the name is
      // exact-matched or created, never fuzzy-matched onto a different person.
      const reporterGiven =
        (input.reporter !== undefined && input.reporter !== null) ||
        (input.reporterId !== undefined && input.reporterId !== null);
      if (!reporterGiven && actor.kind === HUMAN_KIND) {
        const resolved = resolveAssignment({ repos: ctx.repos, now }, {
          kind: DICTIONARY_KIND.REPORTER,
          name: actor.id,
          actorKind: HUMAN_KIND,
          forceCreate: true,
        });
        Object.assign(candidate, resolved.patch);
        dictionaryAudit.push(...resolved.audit);
      }

      // Labels grow the registry in the same transaction (§4.4): resolve them to
      // the registry's display names before the row is written, and count the
      // uses. A brand-new task references every label it names (F5-B).
      let labelAudit = [];
      if (candidate.labels.length > 0) {
        const resolved = resolveLabels(ctx, {
          projectId: candidate.projectId,
          names: candidate.labels,
          previousLabels: [],
          now,
        });
        candidate.labels = resolved.stored;
        labelAudit = resolved.audit;
      }

      // 0025 — the structural review marker. `meta.review_of` holds an
      // identifier (`PROJ-0007`), which is what the loop and the SLA patrol
      // match on; the column holds the internal id, and that is what the
      // acceptance gate reads. Resolve once, here, so a dangling reference is
      // refused instead of silently producing a card that is not exempt.
      //
      // Both spellings are stamped from the same resolution. Before this, a
      // card created through the declared top-level `review_of` field carried
      // only the column, so `workflow.reviewOf`/the SLA patrol/candidate
      // projection (all meta readers) could not find its original.
      const marker = resolveReviewMarker(ctx, input.projectId, input, candidate.kind);
      candidate.reviewOfId = marker.reviewOfId;
      candidate.reviewRound = marker.reviewRound;
      if (marker.reviewOfId !== null) {
        // ADR 0014 — the marker is what makes the card a review. The resolver
        // accepts `task` or `review` as the caller's word and lands the stored
        // kind on `review`, so a marker and `kind='review'` cannot disagree.
        candidate.kind = TASK_KIND.REVIEW;
        candidate.meta = mirrorReviewMeta(candidate.meta, marker);
      }

      // 0038/0002 — one acceptance decision, owned by the card. An explicit
      // value wins, a review card is always `off`, and an unresolved card falls
      // back to `auto`. There is no project default to inherit; a project's
      // selection guidance lives outside the board.
      const resolvedAcceptance = resolveCardAcceptance({
        requested: input.acceptanceMode,
        // The reader owns "is this a review card"; `marker.reviewOfId` is the
        // structural result it reads, so the two cannot drift.
        reviewCard: reviewIdentityOf(candidate).isReview,
        kind: candidate.kind,
      });
      candidate.acceptanceMode = resolvedAcceptance.mode;

      // 0032 — freeze the acceptance baseline at creation. `meta.acceptance` is
      // the modern spelling; `acceptance_legacy` is the imported fallback. The
      // review card's list is the original's baseline plus the generic checks,
      // so it gets the hard ceiling; a normal card is capped at the author cap.
      candidate.acceptance = normalizeAcceptanceList(
        candidate.meta?.acceptance ?? candidate.meta?.acceptance_legacy ?? [],
        { maxItems: marker.reviewOfId !== null ? ACCEPTANCE_MAX_ITEMS : ACCEPTANCE_AUTHOR_MAX_ITEMS },
      );
      candidate.acceptanceRevision = candidate.acceptance.length > 0 ? 1 : 0;

      // ADR 0027 — the evolution brief. The goal, criteria and safety cap are
      // the human's decision (G1): an agent may propose them, never write them.
      // The criteria are also the acceptance baseline, written from the same
      // strings, and the database keeps the two in step.
      if (candidate.kind === TASK_KIND.EVOLUTION) {
        // ADR 0027 §5.1 — a `backlog` evolution is a draft: nothing has frozen
        // its criteria, so it cannot leave `backlog` (0010). A human may open
        // one directly; an agent may only file one from an intake request.
        const draft = candidate.status === STATUS.BACKLOG;
        const intakeRequest = intakeRequestOf(input);
        const intakeDraft = draft && intakeRequest !== "";
        assertHumanEvolutionDecision(actor, input, { intakeDraft });
        if (actor.kind !== HUMAN_KIND && !intakeDraft) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message:
              "an agent may only file an unfrozen backlog evolution draft from an intake request",
            details: {
              field: "kind",
              actorKind: actor.kind,
              actorId: actor.id,
              status: candidate.status,
              intakeRequest: intakeRequest === "" ? null : intakeRequest,
            },
            hint: {
              fix:
                "a person creates the card with --kind evolution --goal/--criterion; " +
                "an intake draft needs --status backlog and --meta intake_request=<id>",
            },
          });
        }
        const evolution = buildEvolution({
          goal: input.goal,
          criteria: input.criterion ?? [],
          criterionCommands: input.criterionCommands,
          maxRounds: input.maxRounds,
          // A draft carries no freeze stamp; a direct create is frozen by its
          // author, who must be the person (the agent path above is refused).
          frozenBy: draft ? undefined : actor.id,
          frozenAt: draft ? undefined : now,
        });
        candidate.evolution = evolution;
        candidate.acceptance = [...evolution.criteria];
        candidate.acceptanceRevision = candidate.acceptance.length > 0 ? 1 : 0;
      } else {
        assertNoEvolutionFields(input);
        candidate.evolution = {};
      }

      let task;
      try {
        task = ctx.repos.tasks.insert(candidate);
      } catch (err) {
        // Lost a race: another connection committed the same key between the
        // read above and this insert. The partial unique index is the final
        // arbiter, so converge onto whatever it protected — but only for that
        // one code. Anything else (and an `IDEM_EXISTS` with no row to show)
        // is re-thrown untouched so a real failure is never swallowed.
        if (key !== null && input.allowDup !== true && isDomainError(err) && err.code === ERROR_CODE.IDEM_EXISTS) {
          const existing = ctx.repos.tasks.findByIdemActive(key);
          if (existing !== null) return existing;
        }
        throw err;
      }

      ctx.repos.activities.append({
        taskId: task.id,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.TASK_CREATED,
        changes: {
          project_id: task.projectId,
          identifier: task.identifier,
          status: task.status,
          priority: task.priority,
          acceptance_mode: task.acceptanceMode,
          ...(task.idem === null ? {} : { idem: task.idem }),
          ...(dictionaryAudit.length > 0 ? { dictionaries: dictionaryAudit } : {}),
          ...(labelAudit.length > 0 ? { labels: labelAudit } : {}),
        },
        createdAt: now,
      });
      return task;
    },
    { op: "tasks.create" },
  );

  if (typeof ctx.logger === "function") {
    ctx.logger({
      event: ACTIVITY_EVENT.TASK_CREATED,
      identifier: task.identifier,
      project_id: task.projectId,
      kind: task.kind,
      status: task.status,
      actor: `${actor.kind}:${actor.id}`,
    });
  }
  return task;
}

/**
 * Resolve a create's review reference into the structural marker (0025).
 *
 * `input.reviewOf` (the command/wire field) and `input.meta.review_of` (the
 * loop's metadata convention) are both **identifiers or ids**; the column wants
 * the internal id, resolved in the card's own project. A reference that resolves
 * to nothing, or to another project, is refused: the marker grants the card the
 * review-card acceptance exemption, and that must never be inferred from a name
 * the board cannot confirm.
 *
 * `review_round` is optional and must be a positive integer when present. A
 * round without a reference is refused for the same reason: it would describe an
 * audit that does not exist.
 *
 * @param {object} ctx
 * @param {string} projectId
 * @param {{reviewOf?: unknown, reviewRound?: unknown, meta?: object}} input
 * @param {string} [kind] the new card's kind (already normalized)
 * @returns {{reviewOfId: string|null, reviewRound: number|null, reviewOfIdentifier: string|null}}
 */
function resolveReviewMarker(ctx, projectId, input, kind = TASK_KIND.TASK) {
  const rawRef = input.reviewOf ?? input.meta?.review_of;
  const ref = rawRef === undefined || rawRef === null ? "" : String(rawRef).trim();
  const rawRound = input.reviewRound ?? input.meta?.review_round;
  const roundText = rawRound === undefined || rawRound === null ? "" : String(rawRound).trim();

  if (ref === "") {
    if (roundText !== "") {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "review_round requires review_of — a round without a reviewed card describes nothing",
        details: { field: "review_round", received: rawRound },
        hint: { fix: "pass review_of together with review_round, or drop the round" },
      });
    }
    // ADR 0014 — the review kind is not creatable on its own. A review is a
    // card *about* another card, so the marker is what makes it one.
    if (kind === TASK_KIND.REVIEW) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "kind=review requires review_of — a review exists only relative to the card it audits",
        details: { field: "kind", received: kind, allowed: [...CREATABLE_KINDS] },
        hint: { fix: "pass --review-of <identifier> (and optionally --review-round), or create a task" },
      });
    }
    return { reviewOfId: null, reviewRound: null, reviewOfIdentifier: null };
  }

  // A review is a work card the reviewer can claim. An epic cannot be claimed,
  // so an epic review card would never be woken — it would only age. `task`
  // and the explicit `review` kind both land on the marker; everything else is
  // refused.
  if (kind !== TASK_KIND.TASK && kind !== TASK_KIND.REVIEW) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `a review card must be kind=task or kind=review (got ${JSON.stringify(kind)})`,
      details: { field: "kind", received: kind, allowed: [TASK_KIND.TASK, TASK_KIND.REVIEW] },
      hint: { fix: "create the review card as a task or a review; an epic cannot be claimed or reviewed" },
    });
  }

  const original = ctx.repos.tasks.resolve(projectId, ref);
  if (original === null) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `review_of ${JSON.stringify(ref)} does not name a card in this project`,
      details: { field: "review_of", received: rawRef, projectId },
      hint: { fix: "pass the reviewed card's identifier (e.g. PROJ-0007) or its id" },
    });
  }
  if (original.projectId !== projectId) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `review_of ${JSON.stringify(ref)} names a card in another project`,
      details: { field: "review_of", received: rawRef, projectId, originalProjectId: original.projectId },
    });
  }

  // A review cannot itself be reviewed. One reader owns the predicate, so a
  // column-only row (the structural shape) and a legacy meta-only row agree.
  const originalIsReview = reviewIdentityOf(original).isReview;
  if (originalIsReview) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `review_of ${JSON.stringify(ref)} names a review card; a review cannot itself be reviewed`,
      details: { field: "review_of", received: rawRef, projectId, reviewed: original.identifier },
      hint: { fix: "reopen or re-deliver the original card; the loop will issue a new review for the new round" },
    });
  }

  // A review is evidence about a delivery. Creating one for a card that has not
  // been delivered (or has already left review) lets the reviewer audit a state
  // that does not exist, and `review_round` would describe a delivery that never
  // happened. The loop only dispatches for `in_review` originals; this closes
  // the race between its snapshot and the create.
  if (original.status !== STATUS.IN_REVIEW) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message:
        `review_of ${JSON.stringify(ref)} names ${original.identifier}, which is ${original.status}; ` +
        "a review requires the original in in_review",
      details: {
        field: "review_of",
        received: rawRef,
        projectId,
        original: original.identifier,
        status: original.status,
        expected: STATUS.IN_REVIEW,
        deliveryRound: original.deliveryRound,
      },
      hint: { fix: "deliver the original first: taskctl issue deliver <ref> --report-file -" },
    });
  }

  let round = null;
  if (roundText !== "") {
    round = Number(roundText);
    if (!Number.isInteger(round) || round <= 0) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `review_round must be a positive integer (got ${JSON.stringify(rawRound)})`,
        details: { field: "review_round", received: rawRound },
      });
    }
    // The audited round is the original's current round. A future or stale
    // round can never produce a satisfying outcome; catch it at creation
    // instead of later as `round_mismatch` / `review_stale_round`.
    if (round !== original.deliveryRound) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message:
          `review_round ${round} does not match ${original.identifier}'s current delivery round ` +
          `${original.deliveryRound}`,
        details: { field: "review_round", received: rawRound, expected: original.deliveryRound },
        hint: {
          fix:
            "use the original's current delivery_round, or omit review_round for a " +
            "round-agnostic review",
        },
      });
    }
  }
  return { reviewOfId: original.id, reviewRound: round, reviewOfIdentifier: original.identifier };
}

/**
 * Write the readable mirror of the review marker into `meta`.
 *
 * The meta keys are what the loop's snapshot readers match on
 * (`workflow.reviewOf`, the SLA patrol's `reviewOfRefs`, the candidate
 * projection), while the columns are what the acceptance gate reads. A card
 * that carried only the columns looked like a review card to `isReviewCard`
 * but had no resolvable original, so its verdict was never applied.
 *
 * Returns a new object and never mutates `meta`: `normalizeTaskCreate` keeps
 * the caller's object by reference. The value is normalized rather than
 * trusted — the original's identifier, an integer round — and `review_round` is
 * omitted, not written as null, for a card that audits every round (the
 * readers' "absent means any round" reading).
 *
 * @param {object|null|undefined} meta
 * @param {{reviewOfIdentifier: string|null, reviewRound: number|null}} marker
 * @returns {object}
 */
function mirrorReviewMeta(meta, marker) {
  const next = { ...(meta ?? {}), review_of: marker.reviewOfIdentifier };
  if (marker.reviewRound === null || marker.reviewRound === undefined) delete next.review_round;
  else next.review_round = marker.reviewRound;
  return next;
}

/**
 * Canonicalize a meta patch against the immutable review columns.
 *
 * The columns are the authority; `meta` is the readable mirror. A review card's
 * patch therefore gets the original's identifier and the audited round back,
 * whatever it carried; a card without a marker loses both keys, which also
 * closes the reverse drift (a `meta.review_of` on an ordinary card would make
 * `isReviewCard`'s compatibility fallback disagree with the acceptance gate).
 * Every other key is preserved — including the loop's `rework_round`, which
 * lives on the original, not on a review card.
 *
 * @param {{tasks: {get: (id: string) => object|null}}} repos
 * @param {object} current the task being patched
 * @param {object} meta the caller's patch value
 * @returns {object}
 */
function canonicalReviewMeta(repos, current, meta) {
  if (current.reviewOfId === null || current.reviewOfId === undefined) {
    const next = { ...(meta ?? {}) };
    delete next.review_of;
    delete next.review_round;
    return next;
  }
  // `foreign_keys=ON` (driver.mjs) plus 0025's immutable marker mean a set
  // `reviewOfId` always names a card that still exists.
  const original = repos.tasks.get(current.reviewOfId);
  return mirrorReviewMeta(meta, {
    reviewOfIdentifier: original.identifier,
    reviewRound: current.reviewRound ?? null,
  });
}

/**
 * A review waiver is an audited exception, like a report waiver or a takeover:
 * the reason is what a reader needs to understand why a required check was
 * skipped.
 *
 * @param {unknown} reason
 * @returns {string}
 */
function assertReviewOverrideReason(reason) {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text.length < WAIVER_MIN_REASON_CHARS) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `waiving a required review needs --reason with at least ${WAIVER_MIN_REASON_CHARS} characters`,
      details: {
        field: "reason",
        received: typeof reason === "string" ? reason : null,
        minLength: WAIVER_MIN_REASON_CHARS,
      },
      hint: { fix: 'e.g. --reason "documentation-only change; no independent reviewer is needed"' },
    });
  }
  return text;
}

/**
 * Apply the controlled acceptance-mode change.
 *
 * Asymmetric on purpose:
 *
 *   * `off → auto|human` — any writer may tighten; it only adds a gate.
 *   * every other change — a human only. An agent must not be able to remove a
 *     human gate or waive the review on its own work.
 *   * leaving `agent` — needs a reason, and only when no current-round review
 *     card is still open (an abandoned review blocks the waiver).
 *
 * Review cards and terminal cards are refused. The generic `updateCas` path
 * cannot reach this column (`acceptanceMode` is not in `PATCHABLE`), so an
 * override always leaves this one activity row.
 *
 * @param {object} ctx
 * @param {{task: object, value: string, reason?: string, actor: object, now: string, ifVersion?: number}} input
 * @returns {object} the current task when the value did not change
 */
function applyAcceptanceOverride(ctx, input) {
  const { task, value, reason, actor, now, ifVersion } = input;
  if (task.reviewOfId !== null && task.reviewOfId !== undefined) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "a review card's acceptance mode cannot be changed",
      details: { field: "acceptance_mode", taskId: task.id, reviewOfId: task.reviewOfId },
    });
  }
  if (isTerminalStatus(task.status)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `cannot change acceptance mode on a ${task.status} card`,
      details: { field: "acceptance_mode", status: task.status },
    });
  }

  const next = assertCardAcceptance(value, "acceptance_mode");
  const current = cardAcceptanceOf(task.acceptanceMode);
  if (next === current) return task;

  const human = String(actor.kind ?? "") === HUMAN_KIND;
  const tightening =
    current === ACCEPTANCE_MODE.OFF &&
    (next === ACCEPTANCE_MODE.AUTO || next === ACCEPTANCE_MODE.HUMAN);
  if (!human && !tightening) {
    throw new DomainError(ERROR_CODE.ACCEPTANCE_FORBIDDEN, {
      message: "an agent may only tighten a card's acceptance mode (off → auto|human)",
      details: {
        field: "acceptance_mode",
        from: current,
        to: next,
        actorKind: actor.kind,
        actorId: actor.id,
      },
      hint: { fix: "a human can run this with --as-human" },
    });
  }

  const leavesReview = current === ACCEPTANCE_MODE.AUTO && next !== ACCEPTANCE_MODE.AUTO;
  const overrideReason = leavesReview ? assertReviewOverrideReason(reason) : null;
  if (leavesReview) {
    const open = currentRoundReviews(ctx, task).filter((review) => !isTerminalStatus(review.status));
    if (open.length > 0) {
      throw new DomainError(ERROR_CODE.REVIEW_PENDING, {
        message:
          `${task.identifier} still has an open review for its current delivery round; ` +
          "close or cancel it first",
        details: {
          taskId: task.id,
          identifier: task.identifier,
          round: task.deliveryRound,
          pending: open.map((review) => ({ identifier: review.identifier, status: review.status })),
        },
      });
    }
  }

  const updated = ctx.repos.tasks.setAcceptanceMode({
    id: task.id,
    value: next,
    ifVersion,
    now,
  });
  ctx.repos.activities.append({
    taskId: updated.id,
    actorKind: actor.kind,
    actorId: actor.id,
    event: ACTIVITY_EVENT.ACCEPTANCE_OVERRIDE,
    changes: {
      from: current,
      to: next,
      ...(overrideReason === null ? {} : { reason: overrideReason }),
    },
    createdAt: now,
  });
  return updated;
}

/**
 * @param {object} ctx
 * @param {{id: string, ifVersion?: number, patch?: object, actor: object, assignee?: string, assigneeKind?: string, reporter?: string, reporterKind?: string, forceCreate?: boolean, acceptanceMode?: string, reason?: string}} input
 */
export function updateTask(ctx, input) {
  const actor = actorOf(input.actor);
  const now = ctx.now();
  const acceptanceTarget =
    input.acceptanceMode !== undefined
      ? assertCardAcceptance(input.acceptanceMode, "acceptance_mode")
      : undefined;
  const base = { ...(input.patch ?? {}) };
  // ADR 0041 — the kind travels beside its reference. An assignment made by
  // *id* (the structural spelling, which bypasses the dictionary) is still an
  // assignment: it overwrites the card's snapshot with the kind the caller
  // stated, or with the lane's honest unknown when none was stated, instead of
  // leaving the previous holder's platform behind. A kind stated on its own
  // describes the reference already on the card; `normalizeTaskUpdate` accepts
  // that kind-only patch. A name wins over an id, as it does at the wire.
  if (input.assignee === undefined) {
    if (base.assigneeId !== undefined) {
      base.assigneeKind = input.assigneeKind ?? (base.assigneeId === null ? null : "agent");
    } else if (input.assigneeKind !== undefined) {
      base.assigneeKind = input.assigneeKind;
    }
  }
  if (input.reporter === undefined) {
    if (base.reporterId !== undefined) {
      base.reporterKind = input.reporterKind ?? (base.reporterId === null ? null : HUMAN_KIND);
    } else if (input.reporterKind !== undefined) {
      base.reporterKind = input.reporterKind;
    }
  }
  // An assignee change is a patch in its own right, so the payload may be empty
  // as long as *something* ends up changing (checked once the dictionary has
  // been consulted).
  const patch = Object.keys(base).length === 0 ? {} : normalizeTaskUpdate(base, { now });

  return transaction(
    ctx.db,
    () => {
      const current = ctx.repos.tasks.get(input.id);
      if (current === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${input.id}`, details: { taskId: input.id } });
      }

      // The caller's CAS guards the whole update, not only the final patch: an
      // acceptance append or a review-mode override writes first, so checking it
      // at the patch would let a stale caller through. Same code and details as
      // the repository's lost-update refusal.
      if (input.ifVersion !== undefined && current.version !== input.ifVersion) {
        throw new DomainError(ERROR_CODE.VERSION_CONFLICT, {
          message: `task ${current.identifier} is at version ${current.version}, expected ${input.ifVersion} — re-read and retry once`,
          details: {
            taskId: current.id,
            currentVersion: current.version,
            expectedVersion: input.ifVersion,
          },
        });
      }

      const dictionaryAudit = [];
      if (input.assignee !== undefined) {
        // ADR 0041 — a reassignment writes its own snapshot; the CLI derives a
        // platform when the catalog knows one, a direct caller may state it, and
        // `agent` is the honest answer when nobody did.
        const resolved = resolveAssignment({ repos: ctx.repos, now }, {
          kind: DICTIONARY_KIND.ASSIGNEE,
          name: input.assignee,
          actorKind: input.assigneeKind ?? "agent",
          forceCreate: input.forceCreate,
        });
        Object.assign(patch, resolved.patch);
        dictionaryAudit.push(...resolved.audit);
      }
      if (input.reporter !== undefined) {
        const resolved = resolveAssignment({ repos: ctx.repos, now }, {
          kind: DICTIONARY_KIND.REPORTER,
          name: input.reporter,
          actorKind: input.reporterKind ?? HUMAN_KIND,
          forceCreate: input.forceCreate,
        });
        Object.assign(patch, resolved.patch);
        dictionaryAudit.push(...resolved.audit);
      }

      // A label patch is registered and its use-count delta applied here, against
      // what the task currently names — so `["Bug"] → ["bug", "ui"]` adds one use
      // and re-submitting the same labels changes no count (F5-B).
      let labelAudit = [];
      if (patch.labels !== undefined) {
        const resolved = resolveLabels(ctx, {
          projectId: current.projectId,
          names: patch.labels,
          previousLabels: current.labels,
          now,
        });
        patch.labels = resolved.stored;
        labelAudit = resolved.audit;
      }

      // The structural columns are the authority for the review marker; `meta`
      // is the readable mirror. Canonicalize a meta patch against them so the
      // loop's readers and the acceptance gate can never disagree about which
      // card a review audits.
      if (patch.meta !== undefined) {
        patch.meta = canonicalReviewMeta(ctx.repos, current, patch.meta);
      }

      // 0032 — `meta` is a writable bag; the acceptance baseline is not. The
      // CLI's `issue meta` re-sends the *whole* merged meta object, so an
      // unchanged `acceptance` must pass (otherwise every `issue meta` on a card
      // with a baseline would fail). Only a changed value is refused.
      if (patch.meta !== undefined) {
        for (const key of ["acceptance", "acceptance_legacy"]) {
          if (!Object.hasOwn(patch.meta, key)) continue;
          if (JSON.stringify(patch.meta[key]) === JSON.stringify(current.meta?.[key])) continue;
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: `${key} is frozen; use --acceptance / --drop-acceptance`,
            details: { field: `meta.${key}` },
            hint: {
              fix:
                "append with taskctl issue update --acceptance <text>; " +
                "a human may prune with --drop-acceptance --reason",
            },
          });
        }
      }

      let task = current;
      let acceptanceApplied = false;
      const wantsAcceptance =
        input.acceptance !== undefined ||
        input.acceptanceDrop !== undefined ||
        input.acceptanceRevision !== undefined;
      if (wantsAcceptance) {
        if (input.acceptance !== undefined && input.acceptanceDrop !== undefined) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: "use --acceptance or --drop-acceptance, not both",
            details: { fields: ["acceptance", "acceptance_drop"] },
          });
        }
        if (input.acceptanceRevision !== undefined && input.acceptanceDrop === undefined) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: "--acceptance-revision is only used with --drop-acceptance",
            details: { field: "acceptance_revision" },
          });
        }
        if (current.status === STATUS.IN_REVIEW || isTerminalStatus(current.status)) {
          throw new DomainError(ERROR_CODE.ACCEPTANCE_LOCKED, {
            message: `the acceptance baseline is frozen while ${current.identifier} is ${current.status}`,
            details: { taskId: current.id, status: current.status },
            hint: { fix: "rework the card first; the new delivery round re-opens the baseline" },
          });
        }
        if (input.acceptanceDrop !== undefined) {
          if (actor.kind !== HUMAN_KIND) {
            throw new DomainError(ERROR_CODE.ACCEPTANCE_PRUNE_FORBIDDEN, {
              message: "only a human may remove an acceptance criterion",
              details: { actorKind: actor.kind, actorId: actor.id },
              hint: { fix: "ask a human, or append a new criterion instead" },
            });
          }
          const reason = typeof input.reason === "string" ? input.reason.trim() : "";
          if (reason.length < WAIVER_MIN_REASON_CHARS) {
            throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
              message: `pruning the acceptance baseline needs --reason with at least ${WAIVER_MIN_REASON_CHARS} characters`,
              details: {
                field: "reason",
                received: typeof input.reason === "string" ? input.reason : null,
                minLength: WAIVER_MIN_REASON_CHARS,
              },
            });
          }
          const expected = input.acceptanceRevision ?? current.acceptanceRevision;
          if (expected !== current.acceptanceRevision) {
            throw new DomainError(ERROR_CODE.ACCEPTANCE_STALE_REVISION, {
              message: `acceptance revision changed for ${current.identifier}; re-read the card and retry`,
              details: {
                taskId: current.id,
                expectedRevision: expected,
                currentRevision: current.acceptanceRevision,
              },
            });
          }
          const dropKeys = new Set(
            normalizeAcceptanceList(input.acceptanceDrop, { maxItems: ACCEPTANCE_MAX_ITEMS }).map(acceptanceKey),
          );
          const next = current.acceptance.filter((text) => !dropKeys.has(acceptanceKey(text)));
          if (next.length !== current.acceptance.length) {
            // The trigger reads this activity, so it must be written first.
            ctx.repos.activities.append({
              taskId: current.id,
              actorKind: actor.kind,
              actorId: actor.id,
              event: ACTIVITY_EVENT.ACCEPTANCE_PRUNED,
              changes: {
                reason,
                removed: current.acceptance.filter((text) => dropKeys.has(acceptanceKey(text))),
              },
              createdAt: now,
            });
            task = ctx.repos.tasks.setAcceptance({
              id: current.id,
              acceptance: next,
              expectedRevision: current.acceptanceRevision,
              now,
            });
            acceptanceApplied = true;
          }
        } else if (input.acceptance !== undefined) {
          const appended = normalizeAcceptanceList(input.acceptance, { maxItems: ACCEPTANCE_AUTHOR_MAX_ITEMS });
          const keys = new Set(current.acceptance.map(acceptanceKey));
          const added = appended.filter((text) => !keys.has(acceptanceKey(text)));
          if (added.length > 0) {
            const next = normalizeAcceptanceList([...current.acceptance, ...added], { maxItems: ACCEPTANCE_MAX_ITEMS });
            task = ctx.repos.tasks.setAcceptance({
              id: current.id,
              acceptance: next,
              expectedRevision: current.acceptanceRevision,
              now,
            });
            ctx.repos.activities.append({
              taskId: current.id,
              actorKind: actor.kind,
              actorId: actor.id,
              event: ACTIVITY_EVENT.ACCEPTANCE_CHANGED,
              changes: { added, revision: task.acceptanceRevision },
              createdAt: now,
            });
            acceptanceApplied = true;
          }
        }
      }

      // ADR 0027 — the evolution edits. The goal, criteria and safety cap are
      // the human's goal (G1), the slice cadence is the director's checkpoint
      // decision, and the freeze is the person's confirmation written by the
      // director. The write rides `updateCas`'s `ifVersion`, so a stale caller
      // cannot rewrite the brief; a criterion append also grows the acceptance
      // baseline in the same transaction, from the same strings.
      let evolutionApplied = false;
      const willFreeze = input.evolutionFreeze === true;
      const wantsEvolution =
        input.goal !== undefined ||
        input.criterion !== undefined ||
        input.criterionCommands !== undefined ||
        input.sliceRounds !== undefined ||
        input.maxRounds !== undefined ||
        willFreeze;
      if (wantsEvolution) {
        if (current.kind !== TASK_KIND.EVOLUTION) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message:
              "--goal, --criterion, --criterion-command, --evolution-slice-rounds, " +
              "--evolution-max-rounds and --evolution-freeze belong to an evolution card",
            details: { field: "kind", taskId: current.id, kind: current.kind },
            hint: { fix: "create the card with --kind evolution" },
          });
        }
        // The goal and the evaluation commands stay the person's alone (G1).
        if (input.goal !== undefined && actor.kind !== HUMAN_KIND) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: "an evolution's goal is a human decision",
            details: { field: "goal", actorKind: actor.kind, actorId: actor.id },
            hint: { fix: "ask a person to change the goal with --goal" },
          });
        }
        if (input.criterionCommands !== undefined && actor.kind !== HUMAN_KIND) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: "an evolution's evaluation commands are a human decision",
            details: { field: "criterion_command", actorKind: actor.kind, actorId: actor.id },
            hint: { fix: "ask a person to set a command with --criterion-command" },
          });
        }
        // ADR 0037 — the director may append a criterion. The person's freeze
        // stays the card's origin; the append is the one growth the loop needs
        // when the goal names a property the frozen list leaves unmeasured. It
        // is bounded per update and append-only, because a wrong append is
        // undone by a new evolution, not by an edit; a non-director agent keeps
        // the person's rule. A new criterion is evaluated by the review.
        if (input.criterion !== undefined && actor.kind !== HUMAN_KIND) {
          if (actor.id !== DIRECTOR_ACTOR_ID) {
            throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
              message: "an evolution's criteria are a human decision, or the director's append",
              details: { field: "criterion", actorKind: actor.kind, actorId: actor.id },
              hint: { fix: "ask a person to append a criterion, or let the Director lane append it" },
            });
          }
          const additions = normalizeEvolutionCriteria(input.criterion);
          if (additions.length > EVOLUTION_CRITERIA_APPEND_MAX) {
            throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
              message: `the director may append at most ${EVOLUTION_CRITERIA_APPEND_MAX} criteria per update`,
              details: {
                field: "criterion",
                actorKind: actor.kind,
                actorId: actor.id,
                max: EVOLUTION_CRITERIA_APPEND_MAX,
                received: additions.length,
              },
              hint: { fix: "split the append across updates; the list is append-only" },
            });
          }
        }
        // The safety cap is the person's escalation decision (§3.4): only a
        // human raises or lowers it, and the hard bound stays 64 for everyone.
        if (input.maxRounds !== undefined && actor.kind !== HUMAN_KIND) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: "an evolution's safety cap is a human decision",
            details: { field: "max_rounds", actorKind: actor.kind, actorId: actor.id },
            hint: { fix: "ask a person to raise the cap with --evolution-max-rounds" },
          });
        }
        // A criterion append grows the acceptance baseline, so it reuses the
        // baseline's own lock: once the card is in review or terminal the
        // criteria are frozen for the round, exactly as `--acceptance` is. The
        // evaluation commands ride the same lock: the report a verdict is being
        // written over must not gain a command after the reviewer read it.
        if (
          (input.criterion !== undefined || input.criterionCommands !== undefined) &&
          (current.status === STATUS.IN_REVIEW || isTerminalStatus(current.status))
        ) {
          throw new DomainError(ERROR_CODE.ACCEPTANCE_LOCKED, {
            message: `the acceptance baseline is frozen while ${current.identifier} is ${current.status}`,
            details: {
              taskId: current.id,
              status: current.status,
              field: input.criterion !== undefined ? "criterion" : "criterion_command",
            },
            hint: { fix: "rework the card first; the new delivery round re-opens the baseline" },
          });
        }
        let next = current.evolution ?? {};
        if (input.goal !== undefined) next = withEvolutionGoal(next, input.goal);
        if (input.sliceRounds !== undefined) next = withEvolutionSliceRounds(next, input.sliceRounds);
        if (input.maxRounds !== undefined) next = withEvolutionMaxRounds(next, input.maxRounds);
        if (willFreeze) next = freezeEvolution(next, freezeStampFor(ctx, current, actor, now));
        if (input.criterion !== undefined) {
          const before = new Set(evolutionCriteriaOf(next).map(acceptanceKey));
          next = appendEvolutionCriteria(next, input.criterion);
          const added = evolutionCriteriaOf(next).filter((text) => !before.has(acceptanceKey(text)));
          // `task` carries any baseline write already applied by `--acceptance`
          // in this same update; reading `current` here would build the append
          // on a revision that write has already bumped.
          const baseline = new Set(task.acceptance.map(acceptanceKey));
          const fresh = added.filter((text) => !baseline.has(acceptanceKey(text)));
          if (fresh.length > 0) {
            const grown = normalizeAcceptanceList([...task.acceptance, ...fresh], { maxItems: ACCEPTANCE_MAX_ITEMS });
            task = ctx.repos.tasks.setAcceptance({
              id: current.id,
              acceptance: grown,
              expectedRevision: task.acceptanceRevision,
              now,
            });
            ctx.repos.activities.append({
              taskId: current.id,
              actorKind: actor.kind,
              actorId: actor.id,
              event: ACTIVITY_EVENT.ACCEPTANCE_CHANGED,
              changes: { added: fresh, revision: task.acceptanceRevision },
              createdAt: now,
            });
            acceptanceApplied = true;
          }
        }
        // The command evaluations are applied after any append, so one update
        // can add a criterion and give it a command in the same write.
        if (input.criterionCommands !== undefined) {
          next = {
            ...next,
            evaluation: applyCriterionCommands(
              next.evaluation ?? {},
              evolutionCriteriaOf(next),
              normalizeCriterionCommands(input.criterionCommands),
            ),
          };
        }
        patch.evolution = next;
        evolutionApplied = true;
      }

      if (
        Object.keys(patch).length === 0 &&
        acceptanceTarget === undefined &&
        !acceptanceApplied &&
        !evolutionApplied
      ) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message:
            "nothing to update: pass a patch, an assignee/reporter, --acceptance-mode, an acceptance change, or an evolution edit",
          details: {
            allowed: [
              "title",
              "description",
              "priority",
              "kind",
              "labels",
              "assignee",
              "reporter",
              "acceptance_mode",
              "acceptance",
              "acceptance_drop",
              "goal",
              "criterion",
              "criterion_commands",
              "slice_rounds",
              "max_rounds",
              "evolution_freeze",
            ],
          },
        });
      }

      // Downgrading an epic that still has children would orphan a `task → task`
      // parent edge. The DB trigger (0011) is the machine guarantee; this read is
      // the friendly refusal that names the repair before the write is attempted.
      if (patch.kind !== undefined) {
        // ADR 0014 — the review bit is immutable. A review is created by its
        // marker, never promoted by a patch, and it cannot be demoted while the
        // marker stays. The DB trigger is the machine guarantee; this is the
        // friendly refusal that names the repair.
        const currentIsReview = current.kind === TASK_KIND.REVIEW;
        const nextIsReview = patch.kind === TASK_KIND.REVIEW;
        // ADR 0027 — the evolution kind is create-only and immutable. The
        // patch vocabulary already refuses `--kind evolution`; this is the
        // other direction: an evolution card may not be demoted to task/epic.
        if (current.kind === TASK_KIND.EVOLUTION) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: "an evolution card's kind cannot be changed",
            details: { field: "kind", taskId: current.id, kind: current.kind },
            hint: { fix: "an evolution starts as --kind evolution and stays one" },
          });
        }
        if (currentIsReview !== nextIsReview) {
          if (nextIsReview) {
            throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
              message: "a card becomes a review only through review_of at creation",
              details: {
                field: "kind",
                received: patch.kind,
                allowed: [...CREATABLE_KINDS],
                hint: "create the review card with --review-of <identifier>",
              },
            });
          }
          throw new DomainError(ERROR_CODE.REVIEW_OF_IMMUTABLE, {
            message: "a review card's kind cannot be changed",
            details: { field: "kind", taskId: current.id, kind: current.kind },
            hint: { fix: "reopen or re-deliver the original; the loop issues the next review round" },
          });
        }
        assertEpicDowngradeAllowed(current, patch.kind, ctx.repos.relations.listChildren(input.id));
        // ADR 0027 — an evolution's child is a task and stays one. The DB
        // trigger (0009) is the machine guarantee; this is the friendly read.
        const parentEdge = ctx.repos.relations.getParent(input.id);
        const parentTask = parentEdge === null ? null : ctx.repos.tasks.get(parentEdge.source);
        assertContainerChildPromotionAllowed(current, patch.kind, parentTask);
      }

      // The controlled review decision is a separate write with its own audit
      // row. Doing it first means the generic patch's CAS runs against the
      // returned version, so the two writes cannot be split by another writer.
      let overrideApplied = false;
      if (acceptanceTarget !== undefined) {
        task = applyAcceptanceOverride(ctx, {
          task,
          value: acceptanceTarget,
          reason: input.reason,
          actor,
          now,
          ifVersion: acceptanceApplied ? task.version : input.ifVersion,
        });
        overrideApplied = task !== current;
      }
      if (Object.keys(patch).length === 0) return task;

      const updated = ctx.repos.tasks.updateCas({
        id: input.id,
        // An acceptance write or a review override bumps the row; a no-op must
        // not weaken the caller's CAS, so use the returned version only when
        // something actually wrote.
        ifVersion: overrideApplied || acceptanceApplied ? task.version : input.ifVersion,
        patch,
        now,
      });
      ctx.repos.activities.append({
        taskId: updated.id,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.TASK_UPDATED,
        changes: {
          fields: Object.keys(patch),
          ...(dictionaryAudit.length > 0 ? { dictionaries: dictionaryAudit } : {}),
          ...(labelAudit.length > 0 ? { labels: labelAudit } : {}),
        },
        createdAt: now,
      });
      return updated;
    },
    { op: "tasks.update" },
  );
}

/**
 * The injected assignee lookup for the claim policy: the dictionary entry that
 * names the card's assignee, or `null` for an unassigned card (an open pool).
 * @param {object} ctx
 */
function resolveAssigneeFor(ctx) {
  return (task) =>
    task.assigneeId ? ctx.repos.dictionary.getById(DICTIONARY_KIND.ASSIGNEE, task.assigneeId) : null;
}

/**
 * An audited takeover needs a reason — the same rule (and the same minimum
 * length) the report waiver uses, because the two are the same kind of thing:
 * a documented exception a reviewer has to be able to read.
 * @param {unknown} reason
 * @returns {string} the trimmed reason
 */
function assertStealReason(reason) {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text.length < WAIVER_MIN_REASON_CHARS) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `--allow-steal needs --reason with at least ${WAIVER_MIN_REASON_CHARS} characters`,
      details: {
        field: "reason",
        received: typeof reason === "string" ? reason : null,
        minLength: WAIVER_MIN_REASON_CHARS,
      },
      hint: { fix: 'e.g. --reason "linus is unavailable, taking the card over"' },
    });
  }
  return text;
}

/**
 * Reopening a finished card is an audited act — the same rule (and the same
 * minimum length) as a takeover or a report waiver. The board records it as
 * `task_reopened`, but the reason is what a reader needs to understand why
 * accepted work became active again.
 * @param {unknown} reason
 * @returns {string} the trimmed reason
 */
function assertReopenReason(reason) {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text.length < WAIVER_MIN_REASON_CHARS) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `reopening a terminal card needs --reason with at least ${WAIVER_MIN_REASON_CHARS} characters`,
      details: {
        field: "reason",
        received: typeof reason === "string" ? reason : null,
        minLength: WAIVER_MIN_REASON_CHARS,
      },
      hint: { fix: 'e.g. --reason "customer found a regression in the accepted delivery"' },
    });
  }
  return text;
}

/**
 * The staleness bound a takeover hands to the repository (R3).
 *
 * The verdict already decided *that* the claim may be taken; this says *how
 * old* the heartbeat it is taking must be, so the predicate reaches SQL instead
 * of living only here. `verdict.steal` distinguishes the two cases
 * `decideClaim` folds into `reclaim`: a claim rotted past six hours (its
 * assignee recovers it; anyone else is an audited override) versus one that
 * merely went stale for its holder (only the holder may). Each bound is the
 * threshold that verdict was decided on, one instant
 * earlier — the same comparison `decideClaim` makes, now also made by the
 * writer.
 *
 * @param {string} now @param {boolean} stolen
 */
function staleBound(now, stolen) {
  const at = new Date(now).getTime();
  if (!Number.isFinite(at)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `claim: 'now' is not a usable timestamp (${String(now)})`,
      details: { field: "now", received: String(now) },
    });
  }
  return new Date(at - (stolen ? CLAIM_STALE_ANY_MS : HEARTBEAT_FRESH_MS)).toISOString();
}

/** The `change` comment an audited takeover leaves behind (the readable trail). */
function stealCommentBody(task, verdict, actor, reason) {
  if (verdict.reclaim === true) {
    const stale =
      `Stale-claim takeover on ${task.identifier}: the previous holder ${verdict.stolenFrom} ` +
      `left a claim without a heartbeat for more than 6 hours; `;
    if (verdict.override === true) {
      // The claim rotted, but the route did not: a non-assignee needed the
      // explicit override, and the comment must say whose card it was and why.
      return (
        `${stale}the card is assigned to ${verdict.assignedTo}; ` +
        `${actor.id} re-claimed it with --allow-steal. Reason: ${reason}`
      );
    }
    return `${stale}${actor.id} re-claimed it.`;
  }
  return (
    `Audited takeover on ${task.identifier}: the card was assigned to ${verdict.stolenFrom}; ` +
    `${actor.id} claimed it with --allow-steal. Reason: ${reason}`
  );
}

/**
 * The one place a claim is performed: decide, CAS, audit. Shared by `claim` and
 * by `moveStatus`'s `todo → in_progress` path, so "claim" means the same thing
 * however it is reached.
 *
 * @param {object} ctx
 * @param {{current: object, actor: {kind: string, id: string}, now: string, allowSteal?: boolean, reason?: string, ifVersion?: number}} input
 * @returns {{task: object, reused: boolean, stole: boolean}}
 */
function performClaim(ctx, input) {
  const { current, actor, now, allowSteal, reason, ifVersion, checkBlockers } = input;
  // 0021 — only `active` projects accept claims (first claim, stale recovery,
  // and `todo → in_progress` moves). Mirrored by `tr_tasks_claim_project_active`.
  const project = ctx.repos.projects.get(current.projectId);
  if (project !== null && project.status !== PROJECT_STATUS.ACTIVE) {
    throw new DomainError(ERROR_CODE.PROJECT_NOT_ACTIVE, {
      message: `Cannot claim ${current.identifier}: project ${project.id} is ${project.status}.`,
      details: {
        projectId: project.id,
        projectStatus: project.status,
        taskId: current.id,
        identifier: current.identifier,
      },
      hint: {
        fix: `resume the project first: taskctl project update ${project.id} --status ${PROJECT_STATUS.ACTIVE}`,
      },
    });
  }
  // 0032 — a worker may have written its derived baseline just before claiming.
  // Seed it once, then re-read: the seed bumps `version`, so the claim CAS must
  // use the new row rather than the caller's pre-seed `ifVersion`.
  let task = current;
  let claimVersion = ifVersion;
  if ((current.acceptance ?? []).length === 0) {
    const seeded = normalizeAcceptanceList(
      current.meta?.acceptance ?? current.meta?.acceptance_legacy ?? [],
      { maxItems: ACCEPTANCE_AUTHOR_MAX_ITEMS },
    );
    if (seeded.length > 0) {
      task = ctx.repos.tasks.seedAcceptance({ id: current.id, acceptance: seeded, now });
      claimVersion = task.version;
    }
  }
  const resolveAssignee = resolveAssigneeFor(ctx);
  // Since `0020` `tasks.claimed_by` holds an actor **id**, not a name. The claim
  // holder and the actor `--agent`/`$USER` named are the same person only through
  // the dictionary, so the name is resolved here — once, in the command layer —
  // and every comparison below (`assertClaimable`'s `holder === actor`, the CAS,
  // the loss explainer) works on ids. The audit row still records the *name*:
  // `task_activities.actor_id` is deliberately a free string (0020's boundary).
  const claimantId = resolveActorId(
    { repos: ctx.repos, now },
    { name: actor.id, actorKind: actor.kind },
  );
  const verdict = assertClaimable(task, {
    actor: claimantId,
    actorKind: actor.kind,
    now,
    allowSteal: allowSteal === true,
    resolveAssignee,
    // The holder is an actor id since 0020; name it in the refusal message the
    // way the audit trail names it (the command layer is what has the dictionary).
    describeHolder: (id) => readableHolder(ctx, id),
  });

  if (verdict.action === "reuse") {
    // A second claim by the same actor is not an error and not an event:
    // returning the existing claim keeps agents from piling up activity rows.
    return { task, reused: true, stole: false };
  }

  // `--check-blockers` (opt-in): the board re-derives the dependency read the
  // caller would otherwise do itself. It runs only when a claim is actually
  // being taken — a `reuse` above is the same holder asking again, and a card
  // already in flight is not refused for a predecessor that opened afterwards.
  if (checkBlockers === true) {
    const blockers = ctx.repos.relations.listOpenBlockers(task.id);
    if (blockers.length > 0) {
      throw new DomainError(ERROR_CODE.BLOCKED_BY_PREDECESSOR, {
        message: `${task.identifier} is blocked by ${blockers.map((blocker) => blocker.identifier).join(", ")}`,
        details: {
          taskId: task.id,
          identifier: task.identifier,
          blockers,
        },
        hint: { fix: "wait for the predecessors to reach done, or remove their `blocks` edges" },
      });
    }
  }

  // `--allow-steal` must say why. An assignee's own >6h re-claim is audited too
  // but needs no reason: the staleness *is* the reason. A non-assignee's >6h
  // takeover is an override of the route, so it carries the same `--reason` as
  // any other `--allow-steal`.
  const auditedTakeover =
    verdict.steal === true && (verdict.reclaim !== true || verdict.override === true);
  const stealReason = auditedTakeover ? assertStealReason(reason) : null;

  const fromStatus = task.status;
  if (verdict.reclaim === true) {
    // Re-claiming an in_progress card: the CAS must match status='in_progress'
    // *and* the heartbeat the verdict judged stale — the repository enforces the
    // bound rather than trusting this call site (R3).
    task = ctx.repos.tasks.stealStaleClaim({
      id: task.id,
      ifVersion: claimVersion,
      actor: claimantId,
      // The claim is a record, so it records the kind it was made under — the
      // acting platform, beside the holder (0023).
      claimedKind: actor.kind,
      now,
      staleBefore: staleBound(now, verdict.steal === true),
    });
  } else {
    const result = ctx.repos.tasks.claimCas({
      id: task.id,
      ifVersion: claimVersion,
      actor: claimantId,
      claimedKind: actor.kind,
      now,
    });
    if (!result.claimed) {
      throw explainLostClaim({
        before: task,
        after: result.task,
        actor: claimantId,
        actorKind: actor.kind,
        now,
        ifVersion: claimVersion,
        allowSteal: allowSteal === true,
        resolveAssignee,
        describeHolder: (id) => readableHolder(ctx, id),
      });
    }
    task = result.task;
  }

  ctx.repos.activities.append({
    taskId: task.id,
    actorKind: actor.kind,
    actorId: actor.id,
    event: ACTIVITY_EVENT.TASK_CLAIMED,
    changes: {
      from: fromStatus,
      to: task.status,
      ...(verdict.steal === true ? { stoleFrom: readableHolder(ctx, verdict.stolenFrom) } : {}),
      ...(stealReason === null ? {} : { reason: stealReason }),
    },
    createdAt: now,
  });

  // An audited takeover is only trustworthy if it is readable: leave a `change`
  // comment, which `issue comment list` / `comment list` shows.
  if (verdict.steal === true) {
    addComment(ctx, {
      taskId: task.id,
      kind: COMMENT_KIND.CHANGE,
      body: stealCommentBody(task, { ...verdict, stolenFrom: readableHolder(ctx, verdict.stolenFrom) }, actor, stealReason),
      actor,
    });
  }

  // A child that enters the work starts its container (commands/rollup.mjs).
  // This is the claim path — `issue claim` and `issue move <ref> in_progress`
  // both land here — and it is guarded on a real transition so a re-claim of a
  // card already in progress does not write a second note.
  if (task.status === STATUS.IN_PROGRESS && current.status !== STATUS.IN_PROGRESS) {
    startContainerForChild(ctx, task.id, now);
  }

  return { task, reused: false, stole: verdict.steal === true };
}

/**
 * The held-by value a takeover message names, as a person rather than an id.
 *
 * `decideClaim` reports the previous holder straight off the row, which since
 * `0020` is an actor **id**; the audit comment and the activity's `stoleFrom`
 * should read like a sentence, so it is resolved to the display name. An
 * `--allow-steal` takeover already reports the assignee's display name (it never
 * had an id), so the lookup misses and the value passes through unchanged.
 */
function readableHolder(ctx, value) {
  if (value === undefined || value === null) return value;
  const entry = ctx.repos.dictionary.getById("actor", value);
  return entry?.displayName ?? value;
}

/**
 * Claim a task, or reuse the claim this actor already holds.
 *
 * @param {object} ctx
 * @param {{id: string, actor: object, ifVersion?: number, allowSteal?: boolean, reason?: string}} input
 * @returns {{task: object, reused: boolean, stole: boolean}}
 */
export function claim(ctx, input) {
  const actor = actorOf(input.actor);
  const now = ctx.now();

  const result = transaction(
    ctx.db,
    () => {
      const current = ctx.repos.tasks.get(input.id);
      if (current === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${input.id}`, details: { taskId: input.id } });
      }
      return performClaim(ctx, {
        current,
        actor,
        now,
        allowSteal: input.allowSteal,
        reason: input.reason,
        ifVersion: input.ifVersion,
        checkBlockers: input.checkBlockers === true,
      });
    },
    { op: "tasks.claim" },
  );

  // A second claim by the same holder is not an event (`performClaim` says so by
  // returning `reused`); a real claim is.
  if (typeof ctx.logger === "function" && result.reused !== true) {
    ctx.logger({
      event: ACTIVITY_EVENT.TASK_CLAIMED,
      identifier: result.task.identifier,
      status: result.task.status,
      ...(result.stole === true ? { stole: true } : {}),
      actor: `${actor.kind}:${actor.id}`,
    });
  }
  return result;
}

/**
 * Normalize the optional `waiting` flag on `tasks.heartbeat` (TP-0862).
 *
 * Accepts `undefined`/`null` (no change), `"yes"`/`true` (enter hold-while-waiting),
 * or `"no"`/`false` (clear hold-while-waiting). Any other value is refused.
 *
 * @param {unknown} value
 * @returns {"yes"|"no"|null}
 */
function normalizeHeartbeatWaiting(value) {
  if (value === undefined || value === null) return null;
  if (value === true) return "yes";
  if (value === false) return "no";
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "yes" || trimmed === "no") return trimmed;
  }
  throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message: `waiting must be one of ${HEARTBEAT_WAITING_VALUES.join("|")}, got ${JSON.stringify(value)}`,
    details: { field: "waiting", received: value, allowed: HEARTBEAT_WAITING_VALUES },
  });
}

/**
 * Pulse a claim. Never changes status, so it cannot resurrect finished work.
 * Optionally toggles explicit hold-while-waiting (`waiting: "yes"|"no"`,
 * `waitingReason`, TP-0862) in `meta`.
 *
 * @param {object} ctx
 * @param {{id: string, actor: object, waiting?: string|boolean|null, waitingReason?: string|null}} input
 */
export function heartbeat(ctx, input) {
  const actor = actorOf(input.actor);
  const now = ctx.now();
  const waiting = normalizeHeartbeatWaiting(input.waiting);
  let waitingReason = null;
  if (input.waitingReason !== undefined && input.waitingReason !== null) {
    if (typeof input.waitingReason !== "string") {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `waiting_reason must be a string, got ${typeof input.waitingReason}`,
        details: { field: "waiting_reason", received: typeof input.waitingReason },
      });
    }
    const trimmed = input.waitingReason.trim();
    if (trimmed !== "") waitingReason = trimmed.slice(0, 500);
  }

  return transaction(
    ctx.db,
    () => {
      const existing = ctx.repos.tasks.get(input.id);
      if (existing === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${input.id}`, details: { taskId: input.id } });
      }
      // Decide first so a corrupt row is reported rather than half-repaired.
      if (existing.status === STATUS.IN_PROGRESS && (existing.claimedBy === null || existing.claimedBy === "")) {
        // An epic's unowned `in_progress` is the container auto-start, by
        // design (`rollup.mjs#startContainer`). There is still nothing to
        // pulse — an epic is never anybody's work card — but it is not I2
        // corruption, which is about a work card that lost its holder.
        if (isUnownedContainer(existing)) {
          throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
            message: `${existing.identifier} is a ${existing.kind}; a container carries no claim — nothing to pulse`,
            details: { taskId: existing.id, status: existing.status, kind: existing.kind },
          });
        }
        throw new DomainError(ERROR_CODE.EXECUTION_STATE_CORRUPT, {
          message: `${existing.identifier} is in_progress but nobody claims it`,
          details: { taskId: existing.id, status: existing.status },
        });
      }
      if (
        waitingReason !== null &&
        waiting !== "yes" &&
        existing.meta?.[HEARTBEAT_WAITING_META_KEY] !== "yes"
      ) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message: "waiting_reason requires waiting=yes (or an already-waiting heartbeat hold)",
          details: { field: "waiting_reason" },
        });
      }
      let nextMeta;
      if (waiting === "yes") {
        nextMeta = { ...(existing.meta ?? {}) };
        nextMeta[HEARTBEAT_WAITING_META_KEY] = "yes";
        if (
          existing.meta?.[HEARTBEAT_WAITING_META_KEY] !== "yes" ||
          typeof existing.meta?.[HEARTBEAT_WAITING_SINCE_META_KEY] !== "string" ||
          existing.meta[HEARTBEAT_WAITING_SINCE_META_KEY] === ""
        ) {
          nextMeta[HEARTBEAT_WAITING_SINCE_META_KEY] = now;
        }
        if (waitingReason !== null) {
          nextMeta[HEARTBEAT_WAITING_REASON_META_KEY] = waitingReason;
        }
      } else if (waiting === "no") {
        nextMeta = { ...(existing.meta ?? {}) };
        delete nextMeta[HEARTBEAT_WAITING_META_KEY];
        delete nextMeta[HEARTBEAT_WAITING_SINCE_META_KEY];
        delete nextMeta[HEARTBEAT_WAITING_REASON_META_KEY];
      } else if (waitingReason !== null) {
        nextMeta = { ...(existing.meta ?? {}) };
        nextMeta[HEARTBEAT_WAITING_REASON_META_KEY] = waitingReason;
      }
      // `claimed_by` is an actor id since 0020, so the holder is matched through
      // the dictionary: the pulsing actor's name resolves to the same row the
      // claim wrote (the audit row below keeps the name).
      const holderId = resolveActorId({ repos: ctx.repos, now }, { name: actor.id, actorKind: actor.kind });
      const task = ctx.repos.tasks.setHeartbeat({
        id: input.id,
        actor: holderId,
        now,
        ...(nextMeta === undefined ? {} : { meta: nextMeta }),
        // Name the holder in an `EXECUTION_ACTIVE` refusal (0020: `claimed_by` is
        // an id), the same way the claim refusals do.
        describeHolder: (id) => readableHolder(ctx, id),
      });
      ctx.repos.activities.append({
        taskId: task.id,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.TASK_HEARTBEAT,
        changes: {
          heartbeatAt: task.heartbeatAt,
          ...(waiting === null ? {} : { waiting }),
          ...(waitingReason === null ? {} : { waitingReason }),
        },
        createdAt: now,
      });
      return task;
    },
    { op: "tasks.heartbeat" },
  );
}

/**
 * The epoch markers a **release** or **reopen** of an evolution writes (ADR 0027
 * §4, TP-0233).
 *
 * A release is any move out of `blocked` that is not terminal; a reopen is the
 * terminal → `todo` edge. Both begin a new epoch, so:
 *
 *   * the slice baseline (`meta.checkpoint_round`) becomes `delivery_round - 1`
 *     — the round before this one, because a slice is the rounds after its origin;
 *   * `meta.loop_hold_round` records the epoch's starting round (the audit),
 *     matching the hold key an ordinary card also uses;
 *   * the previous epoch's `meta.checkpoint` decision is cleared — a `stop` or
 *     `escalate` binds the epoch it decided, and its text stays on the trail;
 *   * `evolution_json.max_rounds` (safety) is **absolute**: never reset here.
 *
 * `meta.loop_hold_code` is deliberately kept: it names why the last epoch stopped
 * and the workflow's release detection reads it. `undefined` means "the move is
 * not an epoch boundary" — `moveCas` then leaves `meta_json` untouched.
 *
 * @param {object} current the card before the move
 * @param {string} to the target status
 * @param {boolean} reopen `isReopen(current.status, to)`, already computed
 * @returns {object|undefined} the merged meta to write, or undefined
 */
function evolutionEpochMeta(current, to, reopen) {
  const releasing = current.status === STATUS.BLOCKED && !isTerminalStatus(to);
  if (current.kind !== TASK_KIND.EVOLUTION || (!releasing && !reopen)) return undefined;
  const before = Number.isInteger(current.deliveryRound) ? current.deliveryRound : 0;
  const round = before + (bumpsDeliveryRound(current.status, to) ? 1 : 0);
  return {
    ...(current.meta ?? {}),
    checkpoint_round: String(Math.max(0, round - 1)),
    loop_hold_round: String(round),
    checkpoint: "",
  };
}

/**
 * Move a task's status. The delivery gate is enforced here *and* by the
 * database; this pass exists so the refusal carries a repair command.
 *
 * `noReport: true` + `reason` is the audited waiver (F-B1): it satisfies the
 * gate for the current round and is recorded as `report_waived` instead of
 * `task_moved`, so the card's history says what actually happened.
 *
 * A move out of `done`/`canceled` is a **reopen**: the only legal destination is
 * `todo`, and it must carry a reason. `requireTerminalSource` is the internal
 * flag `reopenStatus` sets so the dedicated command cannot be used as a generic
 * `move … todo` for an already-open card.
 *
 * @param {object} ctx
 * @param {{id: string, to: string, actor: object, ifVersion?: number, noReport?: boolean, reason?: string, allowSteal?: boolean, awaitingReason?: string|null, blockedReason?: string|null, question?: string|null, requireTerminalSource?: boolean}} input
 */
export function moveStatus(ctx, input) {
  const actor = actorOf(input.actor);
  const now = ctx.now();
  const waiverReason = input.noReport === true ? assertWaiverRequest({ noReport: true, reason: input.reason, to: input.to }) : null;
  // M1 — entering `awaiting` must name *which* category of question it is
  // (design §2.1: an enumeration, never free text). Validated here, before the
  // transaction, so a missing reason is refused without having read the board;
  // a move to any other status carries no reason (the column is cleared).
  const awaitingReason =
    input.to === STATUS.AWAITING ? assertAwaitingReason(input.awaitingReason) : null;
  // 0016 — entering `blocked` *may* name the class of the block (SLA-inspection
  // contract §7). Normalized, not asserted: an unstated reason is legal — the
  // inspector reads it as `clarify` — so the only refusal here is a supplied
  // value that is not one of the literals. Any other destination clears it.
  const blockedReason =
    input.to === STATUS.BLOCKED ? normalizeBlockedReason(input.blockedReason) : null;

  let observed = null;
  const movedTask = transaction(
    ctx.db,
    () => {
      const current = ctx.repos.tasks.get(input.id);
      if (current === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${input.id}`, details: { taskId: input.id } });
      }

      // The dedicated command is terminal-only. Checked before the whitelist so
      // an already-open card gets the reopen-specific refusal rather than the
      // generic `todo → todo` one; a terminal card falls through to
      // `assertTransition`, which is what keeps `done → in_progress` a
      // `TERMINAL_STATE` on the plain move route too.
      if (input.requireTerminalSource === true && !isTerminalStatus(current.status)) {
        throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
          message: "only a done/canceled card can be reopened",
          details: { from: current.status, to: input.to },
          hint: { fix: "the card is already open; use a normal move" },
        });
      }

      // Reopening is the `done|canceled → todo` edge. It is audited, and it is
      // closed to review cards: a review is a loop artifact, and reopening the
      // original is what produces the next round's review. Checked before the
      // generic transition refusal so the caller gets the review-specific
      // message (the code is `INVALID_TRANSITION` either way).
      const reopen = isReopen(current.status, input.to);
      const reopenReason = reopen ? assertReopenReason(input.reason) : null;
      const isReviewCard = current.reviewOfId !== null && current.reviewOfId !== undefined;
      if (reopen && isReviewCard) {
        throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
          message: "a review card cannot be reopened; reopen the original card instead",
          details: { from: current.status, to: input.to, reviewOf: current.reviewOfId },
          hint: { fix: "reopen the reviewed card; the loop will issue a review for the new round" },
        });
      }

      transitionPolicyFor(current).assert(input.to);

      // ADR 0027 §5.1 — an intake draft is released only after a person freezes
      // its criteria. The machine guarantee is migration 0010; this is the
      // friendly refusal that names the missing step before the write.
      if (
        current.kind === TASK_KIND.EVOLUTION &&
        input.to === STATUS.TODO &&
        current.status !== STATUS.TODO &&
        !evolutionIsFrozen(current.evolution)
      ) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message: `${current.identifier}: an evolution cannot leave backlog before its criteria are frozen`,
          details: { taskId: current.id, identifier: current.identifier, field: "evolution.frozen_at" },
          hint: { fix: "a person confirms the draft, then the freeze is written (--evolution-freeze)" },
        });
      }

      // 0034 — an agent entering `awaiting` must say what it is waiting for.
      // The question is stored as a `question` comment in this same transaction,
      // so a later gate refusal rolls it back with the move. A human may park a
      // card silently; an agent that already has an unanswered question on the
      // card need not repeat it.
      let questionCommentId = null;
      if (input.to === STATUS.AWAITING) {
        const questionText = typeof input.question === "string" ? input.question.trim() : "";
        if (questionText !== "") {
          questionCommentId = addComment(ctx, {
            taskId: current.id,
            kind: COMMENT_KIND.QUESTION,
            body: questionText,
            actor,
          }).id;
        } else if (actor.kind !== HUMAN_KIND) {
          const comments = ctx.repos.comments.list({ taskId: current.id, limit: 10_000 });
          const openQuestion = latestQuestion(comments);
          if (openQuestion === null || isAnsweredAfter(comments, openQuestion)) {
            throw new DomainError(ERROR_CODE.QUESTION_REQUIRED, {
              message:
                `${current.identifier}: an agent entering awaiting must ask a question ` +
                "(or point at an earlier unanswered one)",
              details: { taskId: current.id, identifier: current.identifier, field: "question" },
              hint: {
                fix: `taskctl issue move ${current.identifier} awaiting --awaiting-reason E2 --question "<what you need>"`,
              },
            });
          }
          questionCommentId = openQuestion.id ?? null;
        }
      }

      // `done` is acceptance, not delivery. Who may perform it is the card's
      // own `acceptance_mode` (a review card is the one structural override) —
      // see `commands/acceptance.mjs` and `domain/status.mjs`.
      if (input.to === STATUS.DONE) assertAcceptance(ctx, current, actor);
      // A card is not delivered or accepted while a child is still in flight.
      // The same rule the automatic rollup applies; the DB trigger is 0026.
      assertChildrenTerminal(ctx, current, input.to);
      // 0032 — acceptance is coverage, not just authority. The current-round
      // delivery report must answer every frozen criterion. A waiver is not
      // evidence; it only excuses the delivery gate.
      if (input.to === STATUS.DONE) assertAcceptanceCoverage(ctx, current);

      // `todo → in_progress` **is** a claim (T-20261009-230500): it must respect
      // the routing lock and stamp `claimed_by/claimed_at/heartbeat_at`, so the
      // CLI (`issue move`) and HTTP surfaces mean the same thing. Every
      // other entry into `in_progress` — a rework from `in_review`/`blocked` —
      // keeps the existing claim untouched.
      if (input.to === STATUS.IN_PROGRESS && current.status === STATUS.TODO) {
        return performClaim(ctx, {
          current,
          actor,
          now,
          allowSteal: input.allowSteal,
          reason: input.reason,
          ifVersion: input.ifVersion,
        }).task;
      }

      const waiver =
        waiverReason === null ? null : { round: current.deliveryRound, reason: waiverReason, at: now };

      if (waiver === null) {
        if (input.to === STATUS.IN_REVIEW) {
          assertDeliveryGate({
            task: current,
            reports: ctx.repos.reports.listGateReports(current.id),
            to: input.to,
          });
          // The artifact contract on the move path: `writeReport` may have put
          // a path-only report on the card, and `in_review` is where a reviewer
          // starts trusting it. The gate projection above carries no evidence,
          // so read the row. A waiver has no report and is deliberately exempt.
          const currentReport = ctx.repos.reports.latestForRound(current.id, current.deliveryRound);
          if (currentReport !== null && currentReport !== undefined) {
            assertDeliveryCommitAnchor(current, currentReport);
          }
        }
      } else if (input.to === STATUS.IN_REVIEW) {
        // The same decision, made once, so the service and the trigger cannot
        // disagree about whether this waiver is good enough.
        assertDeliveryGate({
          task: current,
          reports: ctx.repos.reports.listGateReports(current.id),
          to: input.to,
          waiver,
        });
      }

      // Last, after the delivery gate: a human accepting an `auto` card needs
      // the review cards of the current round resolved. The loop's own write
      // order is original-first, review-last, so system/agent acceptances are
      // deliberately exempt (the function checks the actor).
      if (input.to === STATUS.DONE) assertReviewReady(ctx, current, actor);

      const epochMeta = evolutionEpochMeta(current, input.to, reopen);
      // TP-0862 — leaving `in_progress` always clears explicit hold-while-waiting
      // markers in the same UPDATE so they never leak into a later round or status.
      let moveMeta = epochMeta;
      if (
        current.status === STATUS.IN_PROGRESS &&
        input.to !== STATUS.IN_PROGRESS &&
        current.meta !== null &&
        typeof current.meta === "object" &&
        (Object.hasOwn(current.meta, HEARTBEAT_WAITING_META_KEY) ||
          Object.hasOwn(current.meta, HEARTBEAT_WAITING_SINCE_META_KEY) ||
          Object.hasOwn(current.meta, HEARTBEAT_WAITING_REASON_META_KEY))
      ) {
        moveMeta = { ...(moveMeta ?? current.meta) };
        delete moveMeta[HEARTBEAT_WAITING_META_KEY];
        delete moveMeta[HEARTBEAT_WAITING_SINCE_META_KEY];
        delete moveMeta[HEARTBEAT_WAITING_REASON_META_KEY];
      }

      const task = ctx.repos.tasks.moveCas({
        id: input.id,
        ifVersion: input.ifVersion,
        to: input.to,
        now,
        waiver,
        awaitingReason,
        blockedReason,
        // The repository clears the finished card's `idem`/`archived_at` in the
        // same UPDATE — one revision, and no idempotency-index collision.
        reopen,
        // ADR 0027 §4 / TP-0233 — a release or a reopen starts a new epoch in
        // the same UPDATE, so no reader can see the new status with the old
        // slice baseline.
        meta: moveMeta,
      });
      const openDependents =
        task.status === STATUS.CANCELED
          ? ctx.repos.relations.listOpenDependents(task.id)
          : [];
      ctx.repos.activities.append({
        taskId: task.id,
        actorKind: actor.kind,
        actorId: actor.id,
        // Kept on one line: the activity-vocabulary test reads the literals
        // from the audit row's event-name line itself. Do not put that
        // colon-suffixed key in a comment above it — the scanner finds the
        // first matching line and would read the comment instead.
        event: reopenReason !== null ? ACTIVITY_EVENT.TASK_REOPENED : waiver === null ? ACTIVITY_EVENT.TASK_MOVED : ACTIVITY_EVENT.REPORT_WAIVED,
        changes:
          reopenReason !== null
            ? {
                from: current.status,
                to: task.status,
                reason: reopenReason,
                deliveryRound: task.deliveryRound,
              }
            : waiver === null
              ? {
                  from: current.status,
                  to: task.status,
                  deliveryRound: task.deliveryRound,
                  // M1 — record the entry category alongside the move, so the
                  // card's history says *why* it stopped for a human.
                  ...(awaitingReason === null ? {} : { awaitingReason }),
                  // 0016 — and the same for a block's class, so the trail keeps
                  // the reason even after `blocked_reason` is cleared on exit.
                  ...(blockedReason === null ? {} : { blockedReason }),
                  // 0034 — the question the worker stopped on.
                  ...(questionCommentId === null ? {} : { questionCommentId }),
                  // TP-0859 — open dependents left withheld by canceling their predecessor.
                  ...(openDependents.length === 0 ? {} : { openDependents }),
                }
              : {
                  from: current.status,
                  to: task.status,
                  round: waiver.round,
                  reason: waiver.reason,
                  deliveryRound: task.deliveryRound,
                },
        createdAt: now,
      });
      // TP-0859 — a canceled predecessor still withholds dispatch (documented
      // `blocks` semantics). Leave a discoverable note on each open dependent
      // inside the same transaction so operators see why it stopped and the
      // exact command to resolve the dead edge. Authored as `BOARD_ACTOR`
      // (`system:Board`) rather than the caller so a human canceling a
      // predecessor never triggers `resumeDecision` on an `awaiting` dependent
      // or marks an `in_progress` open question as human-answered.
      for (const dep of openDependents) {
        addComment(ctx, {
          taskId: dep.id,
          kind: COMMENT_KIND.NOTE,
          body:
            `DEPENDENTS_OPEN: Predecessor ${task.identifier} was canceled (blocks relation #${dep.relationId}). ` +
            `Because a canceled predecessor still withholds dispatch, ${dep.identifier} will stay blocked until you ` +
            `remove the edge (\`taskctl relation remove ${task.identifier} ${dep.relationId}\`), ` +
            `reopen ${task.identifier}, or cancel ${dep.identifier}.`,
          actor: BOARD_ACTOR,
        });
      }
      // A card that re-enters the work (a rework from `in_review`, an unblock)
      // starts its container too: the claim path above is not the only way into
      // `in_progress` (commands/rollup.mjs). The test is `hasChildStarted`, not
      // `status === in_progress`: a nested epic delivered straight out of `todo`
      // (`todo → in_review`, 0024) has entered the work as surely as a claimed
      // task, and its parent container must start.
      if (hasChildStarted(task.status)) startContainerForChild(ctx, task.id, now);
      // The container closes itself when its last child lands
      // (commands/rollup.mjs): the same transaction, so a child can never be
      // `done` on a board where its epic still looks unfinished. `canceled` is
      // terminal too, so a cancellation can be the transition that completes the
      // set — it re-checks the container for the same reason `done` does.
      if (task.status === STATUS.DONE || task.status === STATUS.CANCELED) {
        advanceContainerForChild(ctx, task.id, now);
      }
      observed = {
        identifier: task.identifier,
        from: current.status,
        to: task.status,
      };
      return task;
    },
    { op: "tasks.move" },
  );

  // The reopen entry has its own event (`task_reopened`); every other legal
  // transition is a `task_moved`. Logged after the commit for the same reason as
  // a delivery: a rolled-back move did not happen.
  if (observed !== null && input.requireTerminalSource !== true && typeof ctx.logger === "function") {
    ctx.logger({
      event: ACTIVITY_EVENT.TASK_MOVED,
      ...observed,
      actor: `${actor.kind}:${actor.id}`,
    });
  }
  return movedTask;
}

/**
 * Reopen a `done`/`canceled` card to `todo`.
 *
 * The edge, the reason, the round bump and the bookkeeping (released `idem`,
 * cleared `archived_at`) are all `moveStatus`'s; this exists so the command has
 * its own name and so `requireTerminalSource` makes the dedicated route refuse
 * an already-open card. Review cards are refused there.
 *
 * @param {object} ctx
 * @param {{id: string, actor: object, ifVersion?: number, reason: string}} input
 */
export function reopenStatus(ctx, input) {
  const task = moveStatus(ctx, { ...input, to: STATUS.TODO, requireTerminalSource: true });
  // A terminal card re-entering work is rare and operationally significant; the
  // `task_reopened` activity row is the audit, this is the record an operator
  // watching the log wants.
  if (typeof ctx.logger === "function") {
    const actor = input.actor;
    ctx.logger({
      event: ACTIVITY_EVENT.TASK_REOPENED,
      identifier: task.identifier,
      to: task.status,
      reason: input.reason ?? null,
      actor:
        actor !== null && typeof actor === "object"
          ? `${actor.kind ?? UNKNOWN_VALUE}:${actor.id ?? UNKNOWN_VALUE}`
          : null,
    });
  }
  return task;
}

/**
 * Atomically park a card for a human: append the `question` comment (when
 * provided), move the card to `blocked` with its `blocked_reason`, and record
 * `meta.loop_hold_code` / `meta.loop_hold_at` — all inside one SQLite
 * transaction so a refused move never leaves an orphan comment or partial meta.
 *
 * @param {object} ctx
 * @param {{
 *   id: string,
 *   code: string,
 *   blockedReason?: string,
 *   reason?: string,
 *   body?: string|null,
 *   holdAt?: string|null,
 *   ifVersion?: number,
 *   actor: object,
 * }} input
 */
export function holdTask(ctx, input) {
  const code = typeof input.code === "string" ? input.code.trim() : "";
  if (code === "") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "holdTask: code is required",
      details: { field: "code" },
    });
  }
  const blockedReason =
    typeof input.blockedReason === "string" && input.blockedReason.trim() !== ""
      ? input.blockedReason.trim()
      : BLOCKED_REASON.RESOURCE;
  const reason =
    typeof input.reason === "string" && input.reason.trim() !== ""
      ? input.reason.trim()
      : "the loop stopped dispatching after repeated failures";
  const body = typeof input.body === "string" ? input.body.trim() : "";
  const holdAt =
    typeof input.holdAt === "string" && input.holdAt.trim() !== ""
      ? input.holdAt.trim()
      : ctx.now();

  return transaction(
    ctx.db,
    () => {
      const moved = moveStatus(ctx, {
        id: input.id,
        to: STATUS.BLOCKED,
        blockedReason,
        reason,
        ifVersion: input.ifVersion,
        actor: input.actor,
      });
      if (body !== "") {
        addComment(ctx, {
          taskId: input.id,
          body,
          kind: COMMENT_KIND.QUESTION,
          actor: input.actor,
        });
      }
      // `updateTask` replaces `meta` wholesale; read the post-move row inside
      // this transaction and merge so existing keys (`review_scope`,
      // `landing_resolution_ref`, `target`, `acceptance`, …) are preserved.
      const current = ctx.repos.tasks.get(input.id) ?? moved;
      return updateTask(ctx, {
        id: input.id,
        patch: {
          meta: {
            ...(current.meta ?? {}),
            loop_hold_code: code,
            loop_hold_at: holdAt,
          },
        },
        actor: input.actor,
      });
    },
    { op: "tasks.hold" },
  );
}

/**
 * Atomically release a card back to `todo` after a transient failure and
 * append an explanatory `note` comment — all inside one SQLite transaction.
 *
 * @param {object} ctx
 * @param {{
 *   id: string,
 *   reason?: string,
 *   body?: string|null,
 *   ifVersion?: number,
 *   actor: object,
 * }} input
 */
export function releaseTask(ctx, input) {
  const reason =
    typeof input.reason === "string" && input.reason.trim() !== ""
      ? input.reason.trim()
      : "transient failure; returned to the queue";
  const body = typeof input.body === "string" ? input.body.trim() : "";

  return transaction(
    ctx.db,
    () => {
      const moved = moveStatus(ctx, {
        id: input.id,
        to: STATUS.TODO,
        reason,
        ifVersion: input.ifVersion,
        actor: input.actor,
      });
      if (body !== "") {
        addComment(ctx, {
          taskId: input.id,
          body,
          kind: COMMENT_KIND.NOTE,
          actor: input.actor,
        });
      }
      return moved;
    },
    { op: "tasks.release" },
  );
}

/**
 * Atomically settle a review outcome (`auto_accept`, `approve`,
 * `record_verdict`, `reject_task`) in a single SQLite transaction.
 *
 * Host-side git landing remains in the Loop (before `approve` / `auto_accept`);
 * every pure-Board write (meta, comment, round bump, must-fix append, original
 * move, review card close) lands together or rolls back together.
 *
 * @param {object} ctx
 * @param {{
 *   id: string,
 *   outcome: "auto_accept"|"approve"|"record_verdict"|"reject_task",
 *   reviewId?: string|null,
 *   meta?: Record<string, string>|null,
 *   body?: string|null,
 *   reviewNote?: string|null,
 *   mustFix?: string[]|null,
 *   ifVersion?: number,
 *   actor: object,
 * }} input
 */
export function settleReview(ctx, input) {
  const outcome = typeof input.outcome === "string" ? input.outcome.trim() : "";
  if (!SETTLE_OUTCOMES.includes(outcome)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `settleReview: invalid outcome ${JSON.stringify(input.outcome)}`,
      details: { field: "outcome", allowed: SETTLE_OUTCOMES },
    });
  }
  const meta =
    input.meta !== null && typeof input.meta === "object" && !Array.isArray(input.meta)
      ? input.meta
      : null;
  const hasMeta = meta !== null && Object.keys(meta).length > 0;
  const body = typeof input.body === "string" ? input.body.trim() : "";
  const reviewId = typeof input.reviewId === "string" && input.reviewId.trim() !== "" ? input.reviewId.trim() : null;
  const reviewNote = typeof input.reviewNote === "string" ? input.reviewNote.trim() : "";
  const mustFix = Array.isArray(input.mustFix)
    ? input.mustFix.map((item) => String(item ?? "").trim()).filter((item) => item !== "")
    : [];

  return transaction(
    ctx.db,
    () => {
      const current = ctx.repos.tasks.get(input.id);
      if (current === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, {
          message: `task ${input.id} not found`,
          details: { id: input.id },
        });
      }
      if (input.ifVersion !== undefined && current.version !== input.ifVersion) {
        throw new DomainError(ERROR_CODE.VERSION_CONFLICT, {
          message: `task ${input.id} version mismatch: expected ${input.ifVersion}, got ${current.version}`,
          details: { id: input.id, expected: input.ifVersion, actual: current.version },
        });
      }

      let reviewTask = null;
      if (reviewId !== null) {
        if (reviewId === input.id) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: "settleReview: review_ref cannot be the same card as the original task",
            details: { field: "review_ref", review_id: reviewId },
          });
        }
        reviewTask = ctx.repos.tasks.get(reviewId);
        if (reviewTask === null) {
          throw new DomainError(ERROR_CODE.NOT_FOUND, {
            message: `review task ${reviewId} not found`,
            details: { id: reviewId },
          });
        }
        const identity = reviewIdentityOf(reviewTask);
        const matchesOriginal =
          identity.isReview &&
          (identity.originalId === current.id ||
            (identity.originalId === null && identity.originalRef === current.identifier));
        if (!matchesOriginal) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: `settleReview: review_ref ${reviewId} is not a review card of ${input.id}`,
            details: { field: "review_ref", review_id: reviewId, original_id: input.id },
          });
        }
      }

      if (hasMeta) {
        // `updateTask` replaces `meta` wholesale; merge the settlement keys
        // over `current.meta` so existing metadata (`acceptance`, `target`,
        // `flow`, `stage_handoff`, …) survives settlement intact.
        updateTask(ctx, {
          id: input.id,
          patch: { meta: { ...(current.meta ?? {}), ...meta } },
          actor: input.actor,
        });
      }
      if (body !== "") {
        addComment(ctx, {
          taskId: input.id,
          body,
          kind: outcome === "reject_task" ? COMMENT_KIND.CHANGE : COMMENT_KIND.NOTE,
          actor: input.actor,
        });
      }

      const closeReview = () => {
        if (reviewTask === null || isTerminalStatus(reviewTask.status)) return;
        if (reviewNote !== "") {
          addComment(ctx, {
            taskId: reviewId,
            body: reviewNote,
            kind: COMMENT_KIND.NOTE,
            actor: input.actor,
          });
        }
        moveStatus(ctx, { id: reviewId, to: STATUS.DONE, actor: input.actor });
      };

      if (outcome === "auto_accept") {
        return moveStatus(ctx, {
          id: input.id,
          to: STATUS.DONE,
          actor: input.actor,
        });
      }
      if (outcome === "approve") {
        const done = moveStatus(ctx, {
          id: input.id,
          to: STATUS.DONE,
          actor: input.actor,
        });
        closeReview();
        return done;
      }
      if (outcome === "record_verdict") {
        closeReview();
        return ctx.repos.tasks.get(input.id);
      }
      // reject_task: two-hop reopen (in_review -> in_progress bumps round &
      // unlocks acceptance baseline, append must-fix items, then -> todo).
      moveStatus(ctx, {
        id: input.id,
        to: STATUS.IN_PROGRESS,
        actor: input.actor,
      });
      if (mustFix.length > 0) {
        updateTask(ctx, {
          id: input.id,
          acceptance: mustFix,
          actor: input.actor,
        });
      }
      const reopened = moveStatus(ctx, {
        id: input.id,
        to: STATUS.TODO,
        actor: input.actor,
      });
      closeReview();
      return reopened;
    },
    { op: "tasks.settle" },
  );
}

/**
 * Archive a finished task. Status is never touched (I6).
 * @param {object} ctx
 * @param {{id: string, actor: object, ifVersion?: number, days?: number}} input
 */
export function archive(ctx, input) {
  const actor = actorOf(input.actor);
  const now = ctx.now();

  const task = transaction(
    ctx.db,
    () => {
      const current = ctx.repos.tasks.get(input.id);
      if (current === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${input.id}`, details: { taskId: input.id } });
      }
      const { eligible, eligibleAt } = isArchivable(current, {
        now,
        ...(input.days === undefined ? {} : { days: input.days }),
      });
      if (!eligible) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message: `${current.identifier} can be archived from ${eligibleAt}`,
          details: { taskId: current.id, eligibleAt, statusChangedAt: current.statusChangedAt },
          hint: { fix: "wait out the archive window, or archive with an explicit shorter window" },
        });
      }

      const task = ctx.repos.tasks.archive({ id: input.id, ifVersion: input.ifVersion, now });

      // An archived task no longer holds a *live* reference (F5-B), so each label
      // it carried loses one use. That is what eventually lets an otherwise
      // untouched label reach the GC's `use_count = 0` precondition.
      let released = 0;
      for (const name of current.labels) {
        const label = ctx.repos.labels.getByNorm(current.projectId, normalizeLabelName(name));
        if (label !== null) {
          ctx.repos.labels.removeUse(label.id);
          released += 1;
        }
      }

      ctx.repos.activities.append({
        taskId: task.id,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.TASK_ARCHIVED,
        changes: {
          from: current.status,
          archivedAt: task.archivedAt,
          ...(released > 0 ? { labelsReleased: released } : {}),
        },
        createdAt: now,
      });
      return task;
    },
    { op: "tasks.archive" },
  );

  if (typeof ctx.logger === "function") {
    ctx.logger({
      event: ACTIVITY_EVENT.TASK_ARCHIVED,
      identifier: task.identifier,
      status: task.status,
      actor: `${actor.kind}:${actor.id}`,
    });
  }
  return task;
}

/**
 * The board / list read — always the assignee weight order.
 *
 * Operator decision (Terry, 2026-10-29): the weight order
 * (`foundation/task-order.mjs`) is not an option, it is the order. The
 * repository's deterministic `sort_order, created_at, project_id, identifier`
 * order survives where it is the contract — the md export and the weight
 * order's own tie-break — never as a list-read parameter.
 *
 * @param {object} ctx
 * @param {{projectId?: string, status?: string|string[], assigneeId?: string|string[], reviewOfId?: string, includeArchived?: boolean, limit?: number, offset?: number, orderDebug?: boolean, board?: boolean}} [filter]
 */
export function listTasks(ctx, filter = {}) {
  return readOrdered(ctx, filter).tasks;
}

/**
 * `listTasks` plus the `order_debug` projection and the read's totals.
 *
 * A separate function rather than a changed return shape: every existing caller
 * of `listTasks` receives a bare array and must keep receiving one. `orderDebug`
 * is populated only when the caller asks (`orderDebug: true`) — the order is
 * unconditional, the per-card diagnostic is not. `total` is the whole scoped
 * set; `activeTotal` is its non-terminal slice (the board's working set).
 *
 * @param {object} ctx
 * @param {object} [filter] as `listTasks`, plus `orderDebug` and `board`
 * @returns {{tasks: object[], orderDebug: object[]|null, total: number, activeTotal: number}}
 */
export function listOrderedTasks(ctx, filter = {}) {
  const { tasks, orderDebug, total, activeTotal, counts } = readOrdered(ctx, filter);
  return { tasks, orderDebug, total, activeTotal, counts };
}

/** `{status: n}` over the whole scoped ranking — the list read's aggregate. */
function countByStatus(ranked) {
  const counts = {};
  for (const item of ranked) {
    const status = String(item.card.status ?? UNKNOWN_VALUE);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

/** ISO-8601 millis sort lexicographically, but parse so an absent/blank value is 0. */
function instantOf(value) {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? time : 0;
}

/** Ascending string compare — identifiers are ASCII, so this is locale-free. */
function compareStrings(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * Board mode's terminal order: **newest finish first**.
 *
 * `status_changed_at` is the finish clock (written by every move); `created_at`
 * and then `identifier` make the order total even on an old row whose
 * `status_changed_at` was never stamped.
 */
function compareTerminalByFinish(left, right) {
  const leftFinished = instantOf(left.card.statusChangedAt || left.card.createdAt);
  const rightFinished = instantOf(right.card.statusChangedAt || right.card.createdAt);
  if (leftFinished !== rightFinished) return rightFinished - leftFinished;
  const byCreated = instantOf(right.card.createdAt) - instantOf(left.card.createdAt);
  if (byCreated !== 0) return byCreated;
  return compareStrings(String(left.card.identifier), String(right.card.identifier));
}

/**
 * Read a scope and order it.
 *
 * **Scope first, then order** (R16). The filter goes into SQL with **no
 * `LIMIT`**, the order is computed over that whole set, and only then is the
 * page sliced. Ordering the `LIMIT 200` page would be "the wrong page, very
 * neatly sorted" — the defect the contract names.
 *
 * **Board mode** (`board: true`, the web board's per-status pages) keeps the
 * non-terminal cards in the weight order and appends the terminal ones by
 * finish time. It is a read mode on this one route, never a second list order:
 * the default read — `/tasks` without `board`, the CLI and the supervisor's
 * candidates — is unchanged. The page order is no longer the weight order, so
 * `order_debug` is ignored in this mode rather than projecting a different
 * sequence than the caller received. The web board sends it with one status per
 * request, so each column keeps the order while paging independently.
 *
 * The relation counts come from one batched read (`relations.openEdgeCounts`),
 * never one per card.
 *
 * @param {object} ctx @param {object} filter
 * @returns {{tasks: object[], orderDebug: object[]|null, total: number, activeTotal: number, counts: Record<string, number>|null}}
 */
function readOrdered(ctx, filter) {
  const { orderDebug: debugFlag, board: boardFlag, counts: countsFlag, ...rest } = filter;
  // ADR 0014 — `kind` is the stored type, read literally: `task` returns only
  // task cards, `epic` only epics, `review` only reviews. The old translation
  // of `kind=review` into `review_of_id IS NOT NULL` is gone, and `kind=task`
  // no longer returns a review. The read stays in SQL so it holds under
  // `limit`/`offset` and under the weight order, which pages in JS after a
  // full read. `board` is TP-0092's working-set read mode, not a kind filter.
  const scope = rest;
  const debug = debugFlag === true;
  const board = boardFlag === true;

  const scoped = ctx.repos.tasks.list({ ...scope, limit: null });
  const counts = ctx.repos.relations.openEdgeCounts(scoped.map((task) => task.id));
  const ranked = orderTasks(withRelationCounts(scoped, counts), { now: ctx.now() });
  const activeTotal = ranked.filter((item) => !isTerminalStatus(item.card.status)).length;
  // The per-status aggregate is counted over the **whole scoped ranking**, not
  // the page — the same set this read already materialises to compute the order
  // (R16), so it is exact without a second query. It is opt-in: a per-status
  // breakdown costs nothing here, but it is one more field on every board poll.
  const statusCounts = countsFlag === true ? countByStatus(ranked) : null;

  // Board mode splits the same ranking: the active half keeps the weight order,
  // the terminal half is re-sorted by finish time. `ordered` is `ranked` for the
  // default read, so every existing caller's sequence is byte-identical.
  const ordered = board
    ? [
        ...ranked.filter((item) => !isTerminalStatus(item.card.status)),
        ...ranked.filter((item) => isTerminalStatus(item.card.status)).sort(compareTerminalByFinish),
      ]
    : ranked;

  const offset = Number.isInteger(scope.offset) ? scope.offset : 0;
  // `limit: null` is the caller's "give me the whole set" (the repository reads it
  // the same way), so the JS page must not re-impose the default on top of it.
  const limit = Number.isInteger(scope.limit) ? scope.limit : TASK_LIST_DEFAULT_LIMIT;
  const page = scope.limit === null ? ordered.slice(offset) : ordered.slice(offset, offset + limit);
  return {
    tasks: page.map((item) => item.card),
    total: ranked.length,
    activeTotal,
    counts: statusCounts,
    // The projection is **opt-in**, even though the order it projects is not:
    // shipping a per-card diagnostic on every list read would enlarge every
    // response for a question nobody asked. When requested, it covers the whole
    // ranking, not the page — the question it answers is "why is this card where
    // it is", and that needs the cards it beat. In board mode the page follows a
    // different order, so there is no honest projection to return.
    orderDebug: !board && debug ? ranked.map(taskOrderDebugEntry) : null,
  };
}

/** Attach the two relation counts the weight order reads, defaulting to none. */
function withRelationCounts(tasks, counts) {
  return tasks.map((task) => ({ ...task, ...(counts.get(task.id) ?? NO_OPEN_EDGES) }));
}

const NO_OPEN_EDGES = Object.freeze({ blockersOpen: 0, unblocksOpen: 0 });

/**
 * The claimable candidates for an assignee — the read a poll performs *before*
 * claiming. The criteria below are this board's contract; a provider swap
 * changes nothing on this side.
 *
 * A candidate is:
 *   * `ready` — `todo`, assigned to `assignee`, **auto-claimable** (not an
 *     `epic`), and every `blocks` edge pointing at it (its `depends_on`) is
 *     `done`;
 *   * `unassigned` — with `includeUnassigned: true`, a `todo`, auto-claimable,
 *     `depends_on`-done card with no assignee: the public pool any actor may
 *     claim (see `domain/claim.mjs#isAssignee`). This is the read a supervisor
 *     uses when its policy is "claim unassigned tasks too";
 *   * with `stale: true`, `in_progress` whose heartbeat is stale — the same
 *     holder after 30 minutes (`stale_same`), and past 6 hours a card anyone
 *     may *see* (`stale_any`) but only its assignee may re-claim without
 *     `--allow-steal --reason` (ADR 0015) — the recovery pool.
 *
 * An `epic` is withheld from every pool: it is a container, not a unit of work
 * (`domain/claim.mjs#AUTO_CLAIM_EXCLUDED_KINDS`, and the claim gate refuses it
 * too).
 *
 * Read-only: the returned rows are *never* claimed here; claiming still goes
 * through `claim` (and its steal/reuse semantics). The assignee is resolved the
 * way every other read does it — against the dictionary's `id`, `display_name`
 * or `normalized_name` — and an unknown assignee yields an empty list, not an
 * error: asking "what can X claim?" for an X with no cards is a normal answer.
 * The one exception is the pool read: `includeUnassigned` still returns the
 * unassigned cards when the assignee resolves to no dictionary entry, because
 * the pool is not that assignee's to resolve.
 *
 * @param {object} ctx
 * @param {{assignee: string, stale?: boolean, includeUnassigned?: boolean}} input
 */
export function listCandidates(ctx, input = {}) {
  return orderedCandidates(ctx, input).candidates;
}

/**
 * `listCandidates` plus the `order_debug` projection (contract §7.1).
 *
 * The projection is returned only on request (`orderDebug: true`); the candidate
 * order itself is always the weight order.
 *
 * @param {object} ctx
 * @param {object} [input] as `listCandidates`, plus `orderDebug`
 * @returns {{candidates: object[], orderDebug: object[]|null}}
 */
export function listOrderedCandidates(ctx, input = {}) {
  const { candidates, orderDebug } = orderedCandidates(ctx, input);
  return { candidates, orderDebug };
}

/** The bucket order (S3): what a card is *claimable as*, a ruling, not a preference. */
const CANDIDATE_BUCKET_RANK = Object.freeze({ ready: 0, unassigned: 1, stale_same: 2, stale_any: 2 });

/**
 * The candidate read — always the assignee weight order within each bucket.
 *
 * **The scope is pushed into SQL** (R16). The previous form read
 * `list({status:"todo"})` — which the repository caps at 200 rows — and filtered
 * by assignee *in JS*, so an assignee whose claimable card sat past row 200 never
 * saw it. Here the status *and* the assignee set are predicates, the read is
 * unbounded, and the order is computed over the assignee's whole pool.
 *
 * @param {object} ctx
 * @param {{assignee?: string, stale?: boolean, includeUnassigned?: boolean, orderDebug?: boolean}} [input]
 * @returns {{candidates: object[], orderDebug: object[]|null}}
 */
function orderedCandidates(ctx, input = {}) {
  const assignee = String(input.assignee ?? "").trim();
  const includeUnassigned = input.includeUnassigned === true;
  const ids = assigneeEntryIds(ctx, assignee);
  const debug = input.orderDebug === true;
  // An unknown assignee still has a recovery pool: the 6-hour takeover does not
  // depend on the asker owning the card.
  if (ids.length === 0 && !includeUnassigned && input.stale !== true) {
    return { candidates: [], orderDebug: debug ? [] : null };
  }

  const now = ctx.now();
  const isAssignee = (task) => isAutoClaimableKind(task.kind) && ids.includes(task.assigneeId);
  // Every read below is the *whole* scope: no `LIMIT` to truncate it first.
  // 0021 — restrict candidate discovery to `active` projects so paused/archived
  // projects never enter the claim pool.
  const ready =
    ids.length === 0
      ? []
      : ctx.repos.tasks
          .list({ status: STATUS.TODO, assigneeId: ids, activeProjectOnly: true, limit: null })
          .filter(isAssignee);
  const pool = includeUnassigned
    ? ctx.repos.tasks
        .list({ status: STATUS.TODO, unassignedOnly: true, activeProjectOnly: true, limit: null })
        .filter((task) => isAutoClaimableKind(task.kind))
    : [];
  // The recovery pool is **not** scoped to the asker's own cards: past the
  // six-hour bound every agent must be able to *see* a rotted claim (only the
  // assignee may re-claim it without `--allow-steal --reason`), so an agent
  // that has never seen the card must be able to discover it. `staleReason`
  // keeps the 30-minute window holder-only (`stale_same`) — an agent cannot
  // take a card from a live holder early.
  const stale =
    input.stale === true
      ? ctx.repos.tasks
          .list({ status: STATUS.IN_PROGRESS, activeProjectOnly: true, limit: null })
          .filter((task) => isAutoClaimableKind(task.kind))
          .filter((task) => staleReason(task, ids, now) !== null)
      : [];

  // One batched edge read for every pool, not one per card (R16).
  const scoped = [...ready, ...pool, ...stale];
  const counts = ctx.repos.relations.openEdgeCounts(scoped.map((task) => task.id));
  const blockersOpen = (task) => (counts.get(task.id) ?? NO_OPEN_EDGES).blockersOpen;

  const found = [];
  // `allBlockersDone` as a count: an open `blocks` predecessor is what holds a
  // card back, whether it says so through `status = blocked` or not (R14).
  for (const task of ready) {
    if (blockersOpen(task) === 0) found.push({ task, reason: "ready" });
  }
  for (const task of pool) {
    if (blockersOpen(task) === 0) found.push({ task, reason: "unassigned" });
  }
  for (const task of stale) {
    const reason = staleReason(task, ids, now);
    if (reason !== null && blockersOpen(task) === 0) found.push({ task, reason });
  }

  // One ranking over the whole scoped set, consulted inside each bucket.
  const byWeight = new Map(
    orderTasks(withRelationCounts(scoped, counts), { now }).map((item) => [item.card.id, item]),
  );

  // Ready, then the pool this agent may take, then recovery. The weight order
  // refines **within** a bucket and never reorders across one: the bucket says
  // whether the card can be claimed at all, which the contract (S3) keeps as the
  // first key because it is a ruling rather than a preference.
  found.sort((a, b) => {
    const byBucket = CANDIDATE_BUCKET_RANK[a.reason] - CANDIDATE_BUCKET_RANK[b.reason];
    if (byBucket !== 0) return byBucket;
    return byWeight.get(a.task.id).rank - byWeight.get(b.task.id).rank;
  });

  return {
    candidates: found.map(({ task, reason }) =>
      candidateOf(
        task,
        reason,
        (id) => ctx.repos.tasks.get(id)?.identifier ?? null,
        (id) => ctx.repos.dictionary.getById(DICTIONARY_KIND.ASSIGNEE, id)?.displayName ?? null,
      ),
    ),
    // In the order the caller receives them, so the two arrays reconcile
    // line for line; `reason` rides along because the bucket is the first key.
    // Opt-in: the order is unconditional, the per-card diagnostic is not.
    orderDebug: debug
      ? found.map(({ task, reason }) => ({ ...taskOrderDebugEntry(byWeight.get(task.id)), reason }))
      : null,
  };
}

/**
 * The actor ids a free-text assignee names — the public half of
 * `assigneeEntryIds`, for the board read's `--assignee` filter. An unknown name
 * resolves to `[]`, which the repository reads as the empty scope (`1 = 0`)
 * rather than as "no filter".
 *
 * @param {object} ctx
 * @param {string} assignee
 * @returns {string[]}
 */
export function assigneeIdsFor(ctx, assignee) {
  return assigneeEntryIds(ctx, assignee);
}

/**
 * The dictionary entries that name `assignee`: by id, by exact display name, or
 * by normalised name. A read is inclusive — every matching entry's id is kept,
 * so a name that happens to match two entries returns both sets of cards rather
 * than guessing (the *write* path refuses ambiguity; a read must not).
 *
 * @param {object} ctx
 * @param {string} assignee
 * @returns {string[]}
 */
function assigneeEntryIds(ctx, assignee) {
  if (assignee === "") return [];
  const normName = normalizeName(assignee);
  const ids = [];
  for (const entry of ctx.repos.dictionary.list(DICTIONARY_KIND.ASSIGNEE)) {
    if (entry.id === assignee || entry.displayName === assignee || entry.normalizedName === normName) {
      if (!ids.includes(entry.id)) ids.push(entry.id);
    }
  }
  return ids;
}

/**
 * Why an `in_progress` task is in the recovery pool, or `null` when it is not.
 * Mirrors `poll.mjs`: `stale_any` wins over `stale_same`, and both are strict
 * `>` comparisons. A task with no heartbeat is not surfaced — it is an
 * execution-state anomaly the claim path refuses anyway, not a candidate.
 *
 * `stale_same` means "the holder is the person who is asking", a comparison that
 * since `0020` is between actor **ids** (`claimed_by` holds one, and `assigneeIds`
 * are the ids the asked-for name resolves to — `assigneeEntryIds`). Comparing a
 * name to the stored value is exactly the bug the FK removed.
 *
 * @param {object} task
 * @param {string[]} assigneeIds the actor ids the requested assignee resolves to
 * @param {string} now
 * @returns {"stale_same"|"stale_any"|null}
 */
function staleReason(task, assigneeIds, now) {
  if (task.heartbeatAt === null || task.heartbeatAt === undefined || task.heartbeatAt === "") return null;
  const age = new Date(now).getTime() - new Date(task.heartbeatAt).getTime();
  if (!Number.isFinite(age) || age < 0) return null;
  if (age > CLAIM_STALE_ANY_MS) return "stale_any";
  if (assigneeIds.includes(task.claimedBy) && age > CLAIM_STALE_SAME_MS) return "stale_same";
  return null;
}

/**
 * The candidate projection: the card's fields a poll needs, plus `reason` so it
 * can rank ready against recovery without re-deriving it.
 *
 * `target` is the card's own opaque value (`meta.target`), not a project
 * directory: the board still holds no workspace for a project (O3). `meta` is
 * projected whole as the generic escape hatch for a consumer's own keys (a
 * routing field, for example), so a poll does not need an `issue get` per
 * candidate to read one.
 * @param {object} task
 * @param {string} reason
 * @param {((id: string) => string|null)|null} [resolveRef]
 * @param {((id: string) => string|null)|null} [resolveAssigneeName]
 */
function candidateOf(task, reason, resolveRef = null, resolveAssigneeName = null) {
  const meta = task.meta ?? {};
  const identity = reviewIdentityOf(task);
  const reviewOf =
    identity.originalId === null
      ? identity.originalRef
      : (resolveRef?.(identity.originalId) ?? identity.originalRef ?? identity.originalId);
  // The route is a board fact, so the poll gets it without a second `issue get`:
  // the supervisor must claim and dispatch by the card's assignee, never by
  // whichever agent happened to scan it first (ADR 0015). The board still knows
  // nothing about roles — it reports the assignment, not a lane.
  const assigneeId = task.assigneeId ?? null;
  const assignee = assigneeId === null ? null : (resolveAssigneeName?.(assigneeId) ?? assigneeId);
  return {
    id: task.id,
    identifier: task.identifier,
    title: task.title,
    status: task.status,
    priority: task.priority,
    project: task.projectId,
    sort: task.sortOrder ?? 0,
    created_at: task.createdAt,
    target: nonEmptyString(meta.target),
    meta,
    reason,
    assignee,
    assignee_id: assigneeId,
    assignee_kind: task.assigneeKind ?? null,
    // A review card names the card it audits and the round it audits, so the
    // supervisor can pick the review handoff at wake time without a second
    // `issue get`. The identifier is resolved from the structural column; the
    // id remains a valid fallback because `issue get` accepts either spelling.
    review_of: reviewOf,
    review_round: identity.auditedRound,
    // The admission pass names the card's worktree by round; the round is a
    // board fact, read here so the loop needs no second `issue get`.
    delivery_round: task.deliveryRound,
    // The optimistic-concurrency token. The loop's deferral streak resets when
    // a human edits the card between attempts: the new version is the signal.
    version: task.version,
  };
}

/** A meta value as a non-empty string, or `null`. */
function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Whether a move would be allowed, without doing it — the question a UI asks
 * before offering a button.
 *
 * @param {object} ctx
 * @param {{taskId: string, to: string}} input
 */
export function canMove(ctx, input) {
  const task = ctx.repos.tasks.get(input.taskId);
  if (task === null) {
    throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${input.taskId}`, details: { taskId: input.taskId } });
  }
  const verdict = checkDeliveryGate({
    task,
    reports: ctx.repos.reports.listGateReports(task.id),
    to: input.to,
  });
  if (!verdict.ok) return verdict;
  try {
    transitionPolicyFor(task).assert(input.to);
    if (task.status === STATUS.TODO && input.to === STATUS.IN_PROGRESS) {
      const project = ctx.repos.projects.get(task.projectId);
      if (project !== null && project.status !== PROJECT_STATUS.ACTIVE) {
        return {
          ok: false,
          reason: ERROR_CODE.PROJECT_NOT_ACTIVE,
          details: {
            projectId: project.id,
            projectStatus: project.status,
            taskId: task.id,
            identifier: task.identifier,
          },
        };
      }
    }
    // The structural half of the new gates is actor-independent, so the
    // pre-flight answer can carry it. The acceptance mode's *writer* rule and
    // the review-ready check need the actor, which `canMove` is not given — the
    // write itself still refuses those.
    assertChildrenTerminal(ctx, task, input.to);
    if (input.to === STATUS.DONE) assertAcceptanceCoverage(ctx, task);
    if (input.to === STATUS.IN_REVIEW) {
      const report = ctx.repos.reports.latestForRound(task.id, task.deliveryRound);
      if (report !== null && report !== undefined) assertDeliveryCommitAnchor(task, report);
    }
  } catch (err) {
    return { ok: false, reason: err.code, details: err.details };
  }
  return { ok: true };
}
