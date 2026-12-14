/**
 * Run steering supplement routes (BM-12 / ADR 0056).
 *
 *   - `POST /api/v1/tasks/:ref/supplements` — persist mid-run guidance targeting
 *     the card's live running session; enforces identity whitelist, anti-self-steer,
 *     preflight capability, quota cap, and `idem` idempotency.
 *   - `GET /api/v1/tasks/:ref/supplements` — list supplements for a card together
 *     with `active_run` metadata (`session_id`, `dispatch_gen`, `owner`, `owner_kind`,
 *     `seg`, `can_supplement`, `used`, `limit`).
 *   - `GET /api/v1/supplements/:id` — fetch one supplement row (used by the
 *     supervisor pool to hydrate a mailbox pointer).
 *   - `POST /api/v1/supplements/:id/receipt` — Board-only CAS receipt transition
 *     (`delivered` | `retryable` | `failed`).
 */

import {
  RECEIPT_TARGET_STATUSES,
  SUPPLEMENT_FAILURE_REASONS,
  SUPPLEMENT_STATUSES,
} from "../../core/index.mjs";
import { activeRunToWire, supplementToWire } from "../../foundation/wire.mjs";
import { bool, int, intOrUndefined, oneOf, shape, str } from "../requests.mjs";
import { lookupFor, resolveTask } from "../task-view.mjs";

const CREATE_BODY = shape({
  body: str(),
  idem: str(),
  expected_session_id: str(),
  expected_dispatch_gen: int(),
});

const LIST_QUERY = shape({
  session_id: str(),
  dispatch_gen: str(),
  status: oneOf(SUPPLEMENT_STATUSES),
  limit: str(),
});

const RECEIPT_BODY = shape({
  status: oneOf(RECEIPT_TARGET_STATUSES),
  dispatch_gen: int(),
  reason: oneOf(SUPPLEMENT_FAILURE_REASONS),
  error: str(),
  attempted: bool(),
});

/** @param {object} router @param {{board: object}} surface */
export function registerSupplementRoutes(router, surface) {
  const { commands, repos } = surface.board;

  router.post(
    "/api/v1/tasks/:ref/supplements",
    ({ params, body, actor, session }) => {
      const task = resolveTask(repos, params.ref);
      const created = commands.createSupplement({
        taskId: task.id,
        body: body.body,
        idem: body.idem,
        expectedSessionId: body.expected_session_id,
        expectedDispatchGen: body.expected_dispatch_gen,
        actor,
        requestSessionId: session,
      });
      return {
        supplement: supplementToWire(created.supplement, { lookup: lookupFor(repos) }),
        run_cap: created.runCap,
      };
    },
    { body: CREATE_BODY },
  );

  router.get(
    "/api/v1/tasks/:ref/supplements",
    ({ params, query }) => {
      const task = resolveTask(repos, params.ref);
      const sessionId = query.get("session_id");
      const dispatchGen = intOrUndefined(query.get("dispatch_gen"), "dispatch_gen");
      const status = query.get("status");
      const limit = intOrUndefined(query.get("limit"), "limit");
      const listed = commands.listSupplements({
        taskId: task.id,
        ...(sessionId === null || sessionId === "" ? {} : { sessionId }),
        ...(dispatchGen === undefined ? {} : { dispatchGen }),
        ...(status === null || status === "" ? {} : { status }),
        ...(limit === undefined ? {} : { limit }),
      });
      const lookup = lookupFor(repos);
      return {
        supplements: listed.supplements.map((s) => supplementToWire(s, { lookup })),
        active_run: activeRunToWire(listed.activeRun),
      };
    },
    { query: LIST_QUERY },
  );

  router.get("/api/v1/supplements/:id", ({ params }) => {
    const supplement = commands.getSupplement({ id: params.id });
    return {
      supplement: supplementToWire(supplement, { lookup: lookupFor(repos) }),
    };
  });

  router.post(
    "/api/v1/supplements/:id/receipt",
    ({ params, body, actor }) => {
      const updated = commands.recordSupplementReceipt({
        id: params.id,
        status: body.status,
        dispatchGen: body.dispatch_gen,
        reason: body.reason,
        error: body.error,
        attempted: body.attempted,
        actor,
      });
      return {
        supplement: supplementToWire(updated, { lookup: lookupFor(repos) }),
      };
    },
    { body: RECEIPT_BODY },
  );
}
