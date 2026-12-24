/**
 * Task routes — including the two that matter most for M2:
 *
 *   `POST /api/v1/tasks/:ref/move`     the delivery gate, visible
 *   `POST /api/v1/tasks/:ref/deliver`  the atomic "report + in_review"
 *
 * Both accept `--no-report`'s wire form (`no_report` + `reason`, F-B1); both
 * refuse it in the same places the core does, because this layer *is* core
 * called over HTTP — it validates nothing the commands do not.
 *
 * Addressing a card and projecting it to the wire are not this module's
 * business: `server/task-view.mjs` owns that seam, because five sibling routes
 * answer with a task too.
 */

import { PRIORITIES, TASK_KINDS, TASK_OPS } from "../../core/index.mjs";
import { liveSessionTaskIds } from "../../core/commands/agent-sessions.mjs";
import { HUMAN_KIND, STATUS_CANCELED } from "../../foundation/constants.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { reportToWire, workflowToWire } from "../../foundation/wire.mjs";
import { arr, bool, int, intOrUndefined, project, REQUEST, shape, str, trailLimitOr, truthy } from "../requests.mjs";
import { lookupFor, reportsWire, resolveTask, taskDetail, taskPayload, taskWire } from "../task-view.mjs";

// Declared request schemas — what the contract snapshot freezes
// (`routes[].request`); `src/server/requests.mjs` owns the vocabulary and the
// "declared, not enforced" stance. A field a handler reads but a declaration
// omits would be invisible to the contract, so these are written from the
// handler bodies below, field for field.

/**
 * `GET /api/v1/tasks` — the board read's filters.
 *
 * The read is always the assignee weight order (operator decision, Terry
 * 2026-10-29); there is no `order` parameter. `order_debug` asks for the weight
 * order's per-card projection. This is the C-WEIGHT-1 contract's §7.1 surface.
 */
const LIST_QUERY = shape({
  project_id: str(),
  status: REQUEST.statuses, // `?status=a&status=b` — a repeated query param
  assignee_id: str(),
  // `assignee` is a free-text name resolved against the dictionary; it,
  // `assignee_id` and `assignee_kind` are three spellings of one filter and are
  // refused together.
  assignee: str(),
  // The board's two-valued kind category (`human|agent`), not the raw column:
  // a platform kind (`claude`, …) counts as an agent. See the handler.
  assignee_kind: str(),
  priority: REQUEST.priority,
  // Free text over identifier / title / labels, case-insensitive substring.
  q: str(),
  review_of: str(), // a task ref; resolved below to the structural id
  parent: str(), // a task ref; the child cards of that parent
  kind: str(),
  label: arr(str()), // repeated: every label must be present (exact display name)
  target: str(), // meta.target, compared as text
  meta: arr(str()), // repeated `key=value`; every pair must hold
  include_archived: str(),
  // The active scope and the aggregate-only read. `active` keeps the non-terminal
  // half (the loop's and the doctor's working set); `counts` adds a per-status
  // aggregate over the whole scoped set, never the page.
  active: str(),
  counts: str(),
  // The batched read of refs a caller already holds (the loop's own files name
  // cards by identifier; one call instead of one per row).
  identifier: arr(str()),
  limit: str(),
  offset: str(),
  order_debug: str(),
  // Board mode: the web board's per-status page order — active cards in the
  // weight order, then done/canceled by finish time. A read mode, not a second
  // order for `/tasks`: omitting it keeps the weight order unchanged. The board
  // sends it with one `status` per request, so each column keeps this order
  // while paging.
  board: str(),
});

/**
 * The `assignee_kind` filter's closed vocabulary — the board's two-valued kind
 * category (`human|agent`). The stored column is deliberately **not** closed: a
 * kind is a platform name (`claude`, `codex`, …) or `human`, and the read side
 * maps everything non-human to `agent` the way `web/src/lib/actor-kind.js` does.
 */
const LIST_ASSIGNEE_KINDS = Object.freeze([HUMAN_KIND, "agent"]);

/** A `--meta` key the JSON path can name as one top-level property. */
const META_KEY = /^[A-Za-z0-9_.-]+$/;

/**
 * `?meta=key=value` pairs → `{key, value}`.
 *
 * The key whitelist keeps the JSON path well-formed (the path is a *bound
 * parameter*, never interpolated, so this is about correctness, not injection).
 * A value may itself contain `=`; only the first one splits.
 *
 * @param {string[]} pairs
 * @returns {{key: string, value: string}[]}
 */
function parseMetaFilters(pairs) {
  return pairs.map((pair) => {
    const at = pair.indexOf("=");
    const key = at === -1 ? "" : pair.slice(0, at);
    if (key === "" || !META_KEY.test(key)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `meta filter ${JSON.stringify(pair)} is not key=value with a [A-Za-z0-9_.-] key`,
        details: { field: "meta", received: pair },
      });
    }
    return { key, value: pair.slice(at + 1) };
  });
}

/** `GET /api/v1/tasks/candidates` — `assignee` is the one field the route insists on. */
const CANDIDATES_QUERY = shape(
  { assignee: str(), stale: str(), include_unassigned: str(), order_debug: str() },
  ["assignee"],
);

/**
 * `GET /api/v1/tasks/:ref` — the item read's one knob.
 *
 * `comment_limit` bounds the item's comment trail only (`0` = no cap), like
 * `GET …/comments`'s `limit`. The default matches the CLI's: a one-shot progress
 * answer carries the newest 50 and can ask for more.
 */
const DETAIL_QUERY = shape({ comment_limit: str() });
/** The item read's default trail length: the newest 50. */
const COMMENT_LIMIT_DEFAULT = 50;

// The six task bodies are **projected** from the command's own input declaration
// (`src/core/commands/tasks-input.mjs`), so this route's shape, the CLI's flags
// and the CLI's body all read from one record instead of three hand-kept lists.
// Adding a field there adds it here; `scripts/verify/route-request.mjs` still
// proves the projection equals what each handler below actually reads.

/** `POST /api/v1/tasks` — the create body, every field the command is handed. */
const CREATE_BODY = project(TASK_OPS.create);

/**
 * `POST /api/v1/tasks/reconcile` — the container sweep, and (with `workflow`)
 * the board's workflow plan.
 *
 * Without `workflow`, only `dry_run` is read: the sweep takes no scope, because
 * "every non-terminal epic" is the scope (commands/rollup.mjs#reconcileContainers).
 * `workflow` adds the review outcomes/dispatch decisions; the loop supplies its
 * own reviewer/age/cap knobs; the cards carry their own acceptance mode.
 */
const RECONCILE_BODY = shape({
  dry_run: bool(),
  workflow: bool(),
  assignee: str(),
  review_aging_ms: int(),
  rework_max_rounds: int(),
  evolution_slice_rounds: int(),
  evolution_max_rounds: int(),
  max_actions: int(),
});

/**
 * `PATCH /api/v1/tasks/:ref` — a partial update.
 *
 * `status` is deliberately absent: the route **refuses** it (`INVALID_TRANSITION`,
 * "use move or deliver"), and a declared shape lists what a route accepts, not
 * what it recognises in order to reject.
 */
const PATCH_BODY = project(TASK_OPS.update);

/** `POST /api/v1/tasks/:ref/move` — the transition, plus the audited waiver (F-B1). */
const MOVE_BODY = project(TASK_OPS.move);
/**
 * `POST /api/v1/tasks/:ref/reopen` — `done|canceled → todo`, with its reason.
 *
 * The destination is not on the wire: reopening has exactly one target, and a
 * caller that wants a general move uses `/move`. `reason` is the audited
 * exception; `if_version` is the same CAS the other writes carry.
 */
const REOPEN_BODY = project(TASK_OPS.reopen);
const HOLD_BODY = project(TASK_OPS.hold);
const RELEASE_BODY = project(TASK_OPS.release);
const SETTLE_BODY = project(TASK_OPS.settle);
/**
 * `POST /api/v1/tasks/:ref/claim` — the claim/reclaim verb.
 *
 * A claim is not always a transition: a stale `in_progress` claim is reused,
 * re-claimed or taken over **without the status changing**, so it cannot ride
 * the move route (the transition table has no `in_progress → in_progress`).
 * This is the wire face of `commands.claim`.
 */
const CLAIM_BODY = project(TASK_OPS.claim);

/**
 * `POST /api/v1/tasks/:ref/deliver` — the report, or the waiver that replaces it.
 *
 * `to` is declared (optional — the command defaults it to `in_review`) but the
 * "a report *or* `no_report` + `reason`" rule is a conditional no `properties`
 * map can state, so it stays where it is enforced: `deliver` itself.
 */
const DELIVER_BODY = project(TASK_OPS.deliver);

/** `POST /api/v1/tasks/:ref/assign` — `assign` is `update` with the dictionary in play. */
const ASSIGN_BODY = project(TASK_OPS.assign);

/** `POST /api/v1/tasks/:ref/archive` — a soft delete, optionally backdated. */
const ARCHIVE_BODY = project(TASK_OPS.archive);

/**
 * `POST /api/v1/tasks/:ref/heartbeat` — the pulse of a live claim.
 *
 * The body is empty by design: the card is the path's `:ref` and the pulsing
 * actor is the caller's own identity, so there is nothing for a caller to send.
 * The declaration rides along anyway — it is what pairs this route with
 * `issue heartbeat` in `scripts/verify/route-request.mjs`.
 */
const HEARTBEAT_BODY = project(TASK_OPS.heartbeat);

/** @param {object} router @param {{board: object}} surface */
export function registerTaskRoutes(router, surface) {
  const { commands, repos } = surface.board;

  router.get("/api/v1/tasks", ({ query }) => {
    const statuses = query.getAll("status").filter((value) => value !== "");
    // The filter names a card the caller has in hand, so it accepts either
    // spelling. `requireAnyRef` refuses an identifier that exists in two
    // projects rather than guessing, and a miss is `NOT_FOUND` — an empty page
    // would read as "this card has no reviews".
    const reviewOfRef = query.get("review_of");
    const parentRef = query.get("parent");
    const labels = query.getAll("label").filter((value) => value !== "");
    // Three spellings of one filter. Accepting more than one would silently pick
    // a scope; the caller has to say which it means.
    const assigneeName = query.get("assignee");
    const assigneeId = query.get("assignee_id");
    const assigneeKind = query.get("assignee_kind");
    const assigneeSpellings = [assigneeName, assigneeId, assigneeKind].filter(
      (value) => value !== null,
    );
    if (assigneeSpellings.length > 1) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message:
          "assignee, assignee_id and assignee_kind are spellings of one filter; send one",
        details: { fields: ["assignee", "assignee_id", "assignee_kind"] },
      });
    }
    // The two closed vocabularies are validated here, not by the declaration:
    // a declared enum is not a validator (requests.mjs), so an unknown value is
    // a caller mistake and gets the stable code rather than an empty page.
    const priority = query.get("priority");
    if (priority !== null && !PRIORITIES.includes(priority)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `unknown priority ${JSON.stringify(priority)}`,
        details: { field: "priority", received: priority, allowed: [...PRIORITIES] },
      });
    }
    if (assigneeKind !== null && !LIST_ASSIGNEE_KINDS.includes(assigneeKind)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `unknown assignee_kind ${JSON.stringify(assigneeKind)}`,
        details: { field: "assignee_kind", received: assigneeKind, allowed: [...LIST_ASSIGNEE_KINDS] },
      });
    }
    // An empty `q` is the resting value a cleared search sends; it narrows
    // nothing (`instr(x, '')` is always true), so it is dropped rather than
    // carried into SQL.
    const q = query.get("q");
    // An unknown kind is a caller mistake, not an empty page — the declaration
    // states the vocabulary but does not enforce it. ADR 0014 — `kind` is the
    // stored type and reads literally: `task` no longer returns a review card.
    const kind = query.get("kind");
    const listKinds = TASK_KINDS;
    if (kind !== null && !listKinds.includes(kind)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `unknown kind ${JSON.stringify(kind)}`,
        details: { field: "kind", received: kind, allowed: listKinds },
      });
    }
    const filter = {
      ...(query.get("project_id") === null ? {} : { projectId: query.get("project_id") }),
      ...(statuses.length === 0 ? {} : { status: statuses.length === 1 ? statuses[0] : statuses }),
      ...(assigneeId === null ? {} : { assigneeId }),
      // A name resolves to every dictionary entry it matches; no match is the
      // empty scope (`assigneeId: []` reads as `1 = 0`), never "no filter".
      ...(assigneeName === null ? {} : { assigneeId: commands.resolveAssigneeIds(assigneeName) }),
      ...(assigneeKind === null ? {} : { assigneeKind }),
      ...(priority === null ? {} : { priority }),
      ...(q === null || q === "" ? {} : { q }),
      ...(kind === null ? {} : { kind }),
      ...(labels.length === 0 ? {} : { labels }),
      ...(query.get("target") === null ? {} : { target: query.get("target") }),
      ...(query.getAll("meta").length === 0 ? {} : { metaEquals: parseMetaFilters(query.getAll("meta")) }),
      ...(reviewOfRef === null ? {} : { reviewOfId: resolveTask(repos, reviewOfRef).id }),
      ...(parentRef === null ? {} : { parentId: resolveTask(repos, parentRef).id }),
      // The non-terminal scope and the batched identifier read are pushed into
      // SQL like every other filter (`activeOnly` / `identifier`).
      ...(truthy(query.get("active")) ? { activeOnly: true } : {}),
      ...(query.getAll("identifier").filter((value) => value !== "").length === 0
        ? {}
        : { identifier: query.getAll("identifier").filter((value) => value !== "") }),
      ...(truthy(query.get("counts")) ? { counts: true } : {}),
      includeArchived: truthy(query.get("include_archived")),
      ...(intOrUndefined(query.get("limit")) === undefined ? {} : { limit: intOrUndefined(query.get("limit")) }),
      ...(intOrUndefined(query.get("offset")) === undefined ? {} : { offset: intOrUndefined(query.get("offset")) }),
    };
    const { tasks, orderDebug, total, activeTotal, counts } = commands.listOrderedTasks({
      ...filter,
      orderDebug: truthy(query.get("order_debug")),
      board: truthy(query.get("board")),
    });
    // One batched edge read: `parent_id` rides on every card so a client can
    // derive "is this a child?" without a second request (the waiting view does
    // exactly that). Scoped to the page's own ids — the board issues one read per
    // column, so reading the project's whole edge set seven times would be the
    // wrong page's work.
    const parents = repos.relations.parentIdsOf(tasks.map((task) => task.id));
    // TP-0260 — one read for the page's live sessions, however many cards it
    // holds. The predicate is the same one the single-card read uses.
    const liveSessions = liveSessionTaskIds(repos, tasks.map((task) => task.id));
    // One batched child-progress read, for the same reason: the board pages by
    // status, so a card's children may live in a column that is not loaded. The
    // summary states the server's count rather than the page's guess
    // (`subtask_total` / `subtask_done` / `subtask_canceled`).
    const childCounts = repos.relations.childStatusCounts(tasks.map((task) => task.id));
    // The review target's readable row, likewise batched: the reviewed card may
    // sit in a column whose page is not loaded.
    const reviewTargets = repos.tasks.reviewTargetsOf(tasks.map((task) => task.id));
    return {
      tasks: tasks.map((task) =>
        taskWire(repos, task, {
          parentId: parents.get(task.id) ?? null,
          liveSession: liveSessions.has(task.id),
          childCounts: childCounts.get(task.id) ?? null,
          reviewTarget: reviewTargets.get(task.id) ?? null,
          // TP-0475 — a collection answers status and routing only. The content
          // fields and their collections are the item read's.
          view: "summary",
        }),
      ),
      // The scoped set's size and its non-terminal slice: a client that reads a
      // 500-card page can say how many cards the project really holds, and
      // whether the active half is complete.
      total,
      active_total: activeTotal,
      // Only present when asked for: a per-status aggregate is one more field on
      // every board poll, and the doctor is the only reader that needs it.
      ...(counts === null ? {} : { counts }),
      // Only present when asked for: the diagnostic is opt-in, and an always-on
      // re-derivation of every card's score would be paid by every board poll.
      ...(orderDebug === null ? {} : { order_debug: orderDebug }),
    };
  }, { query: LIST_QUERY });

  router.post("/api/v1/tasks", ({ body, actor }) => {
    // `target` is the card's own value, carried in its meta (the board owns no
    // project directory, so `target` is not a top-level create field). Folding
    // it into `meta` keeps the field working and feeds the idempotency key.
    const meta = body.target === undefined ? body.meta : { ...(body.meta ?? {}), target: body.target };
    const task = commands.createTask({
      projectId: body.project_id,
      title: body.title,
      description: body.description,
      status: body.status,
      priority: body.priority,
      kind: body.kind,
      labels: body.labels,
      meta,
      identifier: body.identifier,
      sourcePath: body.source_path,
      assignee: body.assignee,
      assigneeKind: body.assignee_kind,
      assigneeId: body.assignee_id,
      reporter: body.reporter,
      reporterKind: body.reporter_kind,
      reporterId: body.reporter_id,
      forceCreate: body.force_create === true,
      // Creation idempotency (see `domain/idem.mjs`). A key match returns the
      // existing task with HTTP 200 — `task.id`/`identifier` *are* the answer —
      // so a re-submitted create is a no-op, not a second card.
      idem: body.idem,
      allowDup: body.allow_dup === true,
      // 0038 — the single acceptance decision.
      acceptanceMode: body.acceptance_mode,
      reviewOf: body.review_of,
      reviewRound: body.review_round,
      parent: body.parent,
      // ADR 0027 — the evolution brief (human-only in the command layer).
      goal: body.goal,
      criterion: body.criterion,
      criterionCommands: body.criterion_commands,
      maxRounds: body.max_rounds,
      actor,
    });
    return taskPayload(repos, task);
  }, { body: CREATE_BODY });

  // The container backstop: replay "a child started ⇒ start the epic" and "all
  // children done ⇒ deliver the epic" over the board. Idempotent; `dry_run`
  // computes the plan and writes nothing. This is the repair path for writes
  // that bypassed the service hooks and for children attached after the fact.
  router.post("/api/v1/tasks/reconcile", ({ body }) => {
    if (body.workflow === true) {
      const result = commands.workflowTick({
        assignee: body.assignee ?? null,
        reviewAgingMs: body.review_aging_ms,
        reworkMaxRounds: body.rework_max_rounds,
        // ADR 0027 — the loop's evolution defaults; the planner falls back to
        // the code default only when these are absent.
        evolutionSliceRounds: body.evolution_slice_rounds,
        evolutionMaxRounds: body.evolution_max_rounds,
        maxActions: body.max_actions,
        dryRun: body.dry_run === true,
      });
      return {
        dry_run: result.dryRun,
        scanned: result.scanned,
        actions: result.actions,
        workflow: workflowToWire(result.workflow),
      };
    }
    const result = commands.reconcileContainers({ dryRun: body.dry_run === true });
    // The wire is snake_case like every other route; the command layer is
    // camelCase like every other command.
    return { dry_run: result.dryRun, scanned: result.scanned, actions: result.actions };
  }, { body: RECONCILE_BODY });

  // The poll's read: which claimable cards does `assignee` have? Registered
  // before `/api/v1/tasks/:ref` so the literal `candidates` segment wins over
  // the parameterised one (router matches in registration order).
  router.get("/api/v1/tasks/candidates", ({ query }) => {
    const assignee = query.get("assignee");
    if (assignee === null || assignee.trim() === "") {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "assignee is required",
        details: { field: "assignee" },
        hint: { fix: "GET /api/v1/tasks/candidates?assignee=<name>" },
      });
    }
    const { candidates, orderDebug } = commands.listOrderedCandidates({
      assignee: assignee.trim(),
      stale: truthy(query.get("stale")),
      includeUnassigned: truthy(query.get("include_unassigned")),
      orderDebug: truthy(query.get("order_debug")),
    });
    return { candidates, ...(orderDebug === null ? {} : { order_debug: orderDebug }) };
  }, { query: CANDIDATES_QUERY });

  router.get("/api/v1/tasks/:ref", ({ params, query }) => {
    const task = resolveTask(repos, params.ref);
    // TP-0475 — the item read carries the card's five direct collections in one
    // answer. The list stays status-only; mutation responses stay lean
    // (`taskPayload`); `activities` keeps its own unbounded route.
    return taskDetail(repos, task, {
      commentLimit: trailLimitOr(query.get("comment_limit"), COMMENT_LIMIT_DEFAULT, "comment_limit"),
    });
  }, { query: DETAIL_QUERY });

  router.patch("/api/v1/tasks/:ref", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    const patch = {};
    for (const field of ["title", "description", "priority", "kind", "labels"]) {
      if (body[field] !== undefined) patch[field] = body[field];
    }
    // `--meta k=v` **merges** into what the task already carries. The
    // acceptance baseline is not a meta key since 0032: `acceptance` appends to
    // `tasks.acceptance_json`, and `acceptance_drop` is the audited human prune.
    // Sending `--meta team=panel` must not silently erase anything else, so the
    // merge itself stays.
    const meta = {};
    let metaTouched = false;
    if (body.meta !== undefined) {
      Object.assign(meta, body.meta);
      metaTouched = true;
    }
    if (metaTouched) patch.meta = { ...(current.meta ?? {}), ...meta };
    if (body.status !== undefined) {
      throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
        message: "status is not a patchable field — use move or deliver",
        details: { field: "status" },
        hint: { fix: `taskctl issue move ${current.identifier} <status>` },
      });
    }

    const task = commands.updateTask({
      id: current.id,
      ifVersion: body.if_version,
      patch,
      assignee: body.assignee,
      // ADR 0041 — the assignment snapshot, stated by a direct caller (the CLI
      // derives it from the local role catalog and sends it on `create`/`assign`).
      assigneeKind: body.assignee_kind,
      reporter: body.reporter,
      reporterKind: body.reporter_kind,
      forceCreate: body.force_create === true,
      acceptanceMode: body.acceptance_mode,
      reason: body.reason,
      acceptance: body.acceptance,
      acceptanceDrop: body.acceptance_drop,
      acceptanceRevision: body.acceptance_revision,
      // ADR 0027/0037 — the evolution edits: the goal, the evaluation commands
      // and max_rounds are human-only in the command layer; the director may
      // append 1..3 criteria per update; slice_rounds is the director's
      // checkpoint cadence; evolution_freeze writes the person's confirmation.
      goal: body.goal,
      criterion: body.criterion,
      criterionCommands: body.criterion_commands,
      sliceRounds: body.slice_rounds,
      maxRounds: body.max_rounds,
      evolutionFreeze: body.evolution_freeze === true,
      actor,
    });
    return taskPayload(repos, task);
  }, { body: PATCH_BODY });

  router.post("/api/v1/tasks/:ref/move", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    const task = commands.moveStatus({
      id: current.id,
      to: body.to,
      ifVersion: body.if_version,
      noReport: body.no_report === true,
      reason: body.reason,
      // A `todo → in_progress` move is a claim; `allow_steal` is its audited
      // override (T-20261009-230500).
      allowSteal: body.allow_steal === true,
      // M1 — the `awaiting` entry category (`E1..E5`), required only when the
      // destination is `awaiting`; the command layer is what enforces that.
      awaitingReason: body.awaiting_reason,
      // 0034 — the question an agent asks when it stops in `awaiting`; written
      // as a `question` comment in the same transaction as the move.
      question: body.question,
      // 0016 — the `blocked` card's class (`clarify`…`unknown`, SLA-inspection
      // contract §7), optional; written when the destination is `blocked`, and
      // cleared on any other destination. The command layer enforces both.
      blockedReason: body.blocked_reason,
      actor,
    });
    const openDependents =
      task.status === STATUS_CANCELED
        ? repos.relations.listOpenDependents(task.id).map((dep) => ({
            id: dep.id,
            identifier: dep.identifier,
            status: dep.status,
            relation_id: dep.relationId,
          }))
        : [];
    const warnings =
      openDependents.length === 0
        ? []
        : [
            `DEPENDENTS_OPEN: ${task.identifier} still blocks ${openDependents
              .map((dep) => `${dep.identifier}(${dep.status}, relation #${dep.relation_id})`)
              .join(", ")}; remove the \`blocks\` edge (\`taskctl relation remove\`), reopen ${task.identifier}, or cancel the dependent(s)`,
          ];
    return {
      ...taskPayload(repos, task),
      status: task.status,
      ...(openDependents.length === 0 ? {} : { open_dependents: openDependents, warnings }),
    };
  }, { body: MOVE_BODY });

  // The reopen verb. Its own route (rather than a `/move` shape) so the reason
  // is part of the contract and the UI's drawer has a single, auditable action.
  router.post("/api/v1/tasks/:ref/reopen", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    const task = commands.reopenStatus({
      id: current.id,
      ifVersion: body.if_version,
      reason: body.reason,
      actor,
    });
    return { ...taskPayload(repos, task), status: task.status };
  }, { body: REOPEN_BODY });

  router.post("/api/v1/tasks/:ref/hold", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    const task = commands.holdTask({
      id: current.id,
      code: body.code,
      blockedReason: body.blocked_reason,
      reason: body.reason,
      body: body.body,
      holdAt: body.hold_at,
      ifVersion: body.if_version,
      actor,
    });
    return { ...taskPayload(repos, task), status: task.status };
  }, { body: HOLD_BODY });

  router.post("/api/v1/tasks/:ref/release", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    const task = commands.releaseTask({
      id: current.id,
      reason: body.reason,
      body: body.body,
      ifVersion: body.if_version,
      actor,
    });
    return { ...taskPayload(repos, task), status: task.status };
  }, { body: RELEASE_BODY });

  router.post("/api/v1/tasks/:ref/settle", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    const review =
      typeof body.review_ref === "string" && body.review_ref.trim() !== ""
        ? resolveTask(repos, body.review_ref)
        : null;
    const task = commands.settleReview({
      id: current.id,
      outcome: body.outcome,
      reviewId: review?.id ?? null,
      meta: body.meta,
      body: body.body,
      reviewNote: body.review_note,
      mustFix: body.must_fix,
      ifVersion: body.if_version,
      actor,
    });
    return { ...taskPayload(repos, task), status: task.status };
  }, { body: SETTLE_BODY });

  // The claim/reclaim verb. `performClaim` decides between reuse, a stale
  // re-claim, and a takeover; the route only forwards the actor's intent.
  router.post("/api/v1/tasks/:ref/claim", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    const result = commands.claim({
      id: current.id,
      ifVersion: body.if_version,
      allowSteal: body.allow_steal === true,
      reason: body.reason,
      checkBlockers: body.check_blockers === true,
      actor,
    });
    return {
      ...taskPayload(repos, result.task),
      status: result.task.status,
      reused: result.reused === true,
      stole: result.stole === true,
    };
  }, { body: CLAIM_BODY });

  router.post("/api/v1/tasks/:ref/deliver", ({ params, body, actor, session, seg }) => {
    const current = resolveTask(repos, params.ref);
    const result = commands.deliver({
      taskId: current.id,
      report: body.report ?? null,
      to: body.to,
      ifVersion: body.if_version,
      noReport: body.no_report === true,
      reason: body.reason,
      seg: body.seg ?? seg,
      sessionId: body.session_id ?? session,
      actor,
    });
    return {
      ...taskPayload(repos, result.task),
      report: reportToWire(result.report, { lookup: lookupFor(repos) }),
      report_id: result.report?.id ?? null,
      round: result.report?.round ?? result.task.reportWaiverRound,
      status: result.task.status,
      waived: result.waived,
    };
  }, { body: DELIVER_BODY });

  // The other half of a claim: the pulse a long-running card owes the board, so
  // its `heartbeat_at` stays inside the fresh window and the `heartbeat_stale`
  // SLA row never opens. It refreshes the heartbeat and **nothing else** — never
  // the status, never the holder — so pulsing cannot resurrect work somebody
  // else has finished, and only the holder can pulse at all (the repository's
  // `claimed_by = ?` predicate; a non-holder gets `EXECUTION_ACTIVE`).
  router.post("/api/v1/tasks/:ref/heartbeat", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    return taskPayload(
      repos,
      commands.heartbeat({
        id: current.id,
        actor,
        waiting: body.waiting,
        waitingReason: body.waiting_reason,
      }),
    );
  }, { body: HEARTBEAT_BODY });

  // `assign` is `update` with the dictionary in play. An id bypasses the
  // dictionary entirely (`patch`), a name goes through it (`assignee`/`reporter`)
  // — which is exactly the §4.4 contract, and why there is no add/rm command.
  router.post("/api/v1/tasks/:ref/assign", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    const patch = {};
    if (body.assignee_id !== undefined) patch.assigneeId = body.assignee_id;
    if (body.reporter_id !== undefined) patch.reporterId = body.reporter_id;
    const task = commands.updateTask({
      id: current.id,
      ifVersion: body.if_version,
      patch,
      assignee: body.assignee,
      assigneeKind: body.assignee_kind,
      reporter: body.reporter,
      reporterKind: body.reporter_kind,
      forceCreate: body.force_create === true,
      actor,
    });
    return taskPayload(repos, task);
  }, { body: ASSIGN_BODY });

  router.post("/api/v1/tasks/:ref/archive", ({ params, body, actor }) => {
    const current = resolveTask(repos, params.ref);
    const task = commands.archive({
      id: current.id,
      ifVersion: body.if_version,
      days: body.days,
      actor,
    });
    return taskPayload(repos, task);
  }, { body: ARCHIVE_BODY });

  router.get("/api/v1/tasks/:ref/reports", ({ params }) => {
    const task = resolveTask(repos, params.ref);
    return { reports: reportsWire(repos, task.id) };
  });
}
