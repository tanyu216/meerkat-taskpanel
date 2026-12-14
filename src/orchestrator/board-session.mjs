/**
 * The board-visible card session row.
 *
 * The drawer's Sessions tab is data-driven, so a running conversation is only
 * visible when somebody writes an `agent_sessions` row through `taskctl`. The
 * pool is that writer: one stable row per card per lane (segment `worker` or
 * `reviewer`), keyed by `(task, seg, owner)` so it survives round bumps, and
 * mirrored turn by turn (`running` while a turn is in flight, `closed` or
 * `failed` on every terminal branch).
 *
 * Every write is best-effort. A board that is down, a CLI that hangs or a row
 * that was never registered only logs — a card turn must never fail because
 * its provenance could not be recorded.
 *
 * Node builtins only; the only process boundary is the injected `runCli`.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { ROLE_LANE, SESSION_STATUS, TURN_OUTCOME, TURN_OUTCOMES } from "../foundation/board-vocabulary.mjs";
import {
  BOARD_ACTOR_ID,
  SESSION_REAP_GRACE_MS,
  SYSTEM_KIND,
  TERMINAL_STATUSES,
} from "../foundation/constants.mjs";
import { ERROR_CODE } from "../foundation/errors.mjs";

import { isProcessAlive, runCli, runCliAsync } from "./runtime.mjs";

/** One board write must never hold a turn longer than this. */
export const BOARD_SESSION_CLI_TIMEOUT_MS = 5_000;

/** The `meta.kind` marker that separates these rows from any other session. */
export const BOARD_SESSION_META_KIND = "card-session";

/** A stable segment: one row per card per lane across delivery rounds. */
export const BOARD_SESSION_SEGMENTS = Object.freeze([ROLE_LANE.WORKER, ROLE_LANE.REVIEWER]);

/**
 * The `meta` keys describing where a conversation runs.
 *
 * `native_session_id` is the conversation id the agent runtime itself resumes
 * (`claude --resume`, `codex resume`, `pi --session-id`) — never the board's
 * derived `session_id`, which is a key over `(task, owner, seg)` and resumes
 * nothing. `cwd` is the directory that conversation runs in, so the copied
 * command can `cd` there first. All of them are host observations and stay
 * opaque to the board, the same rule every other `meta` key follows.
 */
export const NATIVE_SESSION_META_ID = "native_session_id";
export const NATIVE_SESSION_META_CWD = "cwd";
/**
 * The lane branch the workspace is checked out on (TP-0500).
 *
 * The loop already owns this fact — `loop/workspaces.json` records the branch it
 * created for the card — so the drawer can name the lane a conversation runs on
 * without the board ever reading the host's git. Host observation, opaque to
 * the board, like every other `meta` key.
 */
export const NATIVE_SESSION_META_BRANCH = "branch";
/** Flat capability snapshot reported at session registration (BM-12 / ADR 0056). */
export const NATIVE_SESSION_META_CAN_SUPPLEMENT = "can_supplement";

/** `meta` object → the CLI's repeated `--meta k=v` pairs. */
function metaArgs(meta) {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return [];
  return Object.entries(meta)
    .filter(([key, value]) => key !== "" && value !== undefined && value !== null && String(value) !== "")
    .flatMap(([key, value]) => ["--meta", `${key}=${String(value)}`]);
}

/** A stored counter: a non-negative integer, or `null` when unknown. */
function analyticsCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/** A stored amount: a non-negative finite number, or `null` when unknown. */
function analyticsAmount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

// TP-0611 — re-exported from `foundation/board-vocabulary.mjs` so existing
// orchestrator callers and tests keep one source of truth without re-spelling
// the outcome literals here.
export { TURN_OUTCOME, TURN_OUTCOMES };

/**
 * The close's analytics meta — the observation layer's one write payload.
 *
 * The turn settlement folds the accumulator's final snapshot into the close's
 * `--meta` keys, so `agent_sessions.meta_json` becomes the aggregation data
 * source (TP-0610's red line: the loop still speaks only taskctl, zero schema
 * migration). The keys, all flat strings on the wire:
 *
 *   `role`         the roster role that ran the turn (the lane's selected role,
 *                  falling back to the acting agent)
 *   `duration_ms`  the last finished turn's wall clock (`telemetry.lastTurnMs`)
 *   `tokens_in` / `tokens_out` / `tokens_cached`
 *                  the usage session's cumulative counters; `tokens_cached` is
 *                  cache-read + cache-write (the known ones summed, an unknown
 *                  one counts as absent, not as 0)
 *   `cost_usd`     claude only (已拍板): the runtime's own cumulative figure
 *                  from the turn result's `modelUsage`/`total_cost_usd`. Codex
 *                  reports no cost and Pi's price-table estimate stays in the
 *                  telemetry columns — neither enters the analytics layer.
 *   `outcome`      one of `TURN_OUTCOMES`
 *
 * Everything is best-effort like every write here: a value the pool never
 * observed is omitted (缺省), never invented as 0 — the aggregation layer reads
 * a missing key as missing data. Nothing but the close carries these keys;
 * `register`/`annotate` keep the identity metadata, and a reaper's close
 * passes no analytics at all.
 *
 * @param {{actorKind?: string|null, role?: string|null, telemetry?: object|null,
 *   outcome?: string|null}} input
 * @returns {object|undefined} the meta object, or undefined when nothing was observed
 */
export function closeAnalyticsMeta(input = {}) {
  const telemetry = input.telemetry !== null && typeof input.telemetry === "object" ? input.telemetry : {};
  const meta = {};
  const role = typeof input.role === "string" ? input.role.trim() : "";
  if (role !== "") meta.role = role;
  const durationMs = analyticsCount(telemetry.lastTurnMs);
  if (durationMs !== null) meta.duration_ms = durationMs;
  const tokensIn = analyticsCount(telemetry.tokensInput);
  if (tokensIn !== null) meta.tokens_in = tokensIn;
  const tokensOut = analyticsCount(telemetry.tokensOutput);
  if (tokensOut !== null) meta.tokens_out = tokensOut;
  const cacheRead = analyticsCount(telemetry.tokensCacheRead);
  const cacheWrite = analyticsCount(telemetry.tokensCacheWrite);
  if (cacheRead !== null || cacheWrite !== null) {
    meta.tokens_cached = (cacheRead ?? 0) + (cacheWrite ?? 0);
  }
  if (input.actorKind === "claude") {
    const cost = analyticsAmount(telemetry.costUsd);
    if (cost !== null) meta.cost_usd = cost;
  }
  if (TURN_OUTCOMES.includes(input.outcome)) meta.outcome = input.outcome;
  return Object.keys(meta).length === 0 ? undefined : meta;
}

/**
 * TP-0416 — the telemetry snapshot → the CLI's telemetry flag group.
 *
 * The accumulator is camelCase (what the pool keeps); the flags are the frozen
 * CLI surface. **Only known values are sent**: an `undefined`/`null` member is
 * omitted, and the board's merge keeps whatever it recorded. That is what makes
 * a cold start safe — it can never blank a good snapshot with a value it did not
 * observe.
 *
 * @param {object|undefined|null} telemetry
 * @returns {string[]}
 */
export function telemetryArgs(telemetry) {
  if (telemetry === null || typeof telemetry !== "object") return [];
  const args = [];
  const models = Array.isArray(telemetry.models) ? telemetry.models : [];
  for (const model of models) {
    if (typeof model === "string" && model !== "") args.push("--model", model);
  }
  if (models.length === 0 && typeof telemetry.model === "string" && telemetry.model !== "") {
    args.push("--model", telemetry.model);
  }
  const text = (flag, value) => {
    if (typeof value === "string" && value !== "") args.push(flag, value);
  };
  const count = (flag, value) => {
    if (Number.isInteger(value) && value >= 0) args.push(flag, String(value));
  };
  text("--role-skill", telemetry.roleSkill);
  text("--role-skill-source", telemetry.roleSkillSource);
  if (Array.isArray(telemetry.skills) && telemetry.skills.length > 0) {
    args.push("--skills", JSON.stringify(telemetry.skills));
  }
  count("--tokens-input", telemetry.tokensInput);
  count("--tokens-output", telemetry.tokensOutput);
  count("--tokens-cache-read", telemetry.tokensCacheRead);
  count("--tokens-cache-write", telemetry.tokensCacheWrite);
  if (typeof telemetry.costUsd === "number" && Number.isFinite(telemetry.costUsd) && telemetry.costUsd >= 0) {
    args.push("--cost-usd", String(telemetry.costUsd));
  }
  text("--started-at", telemetry.startedAt);
  count("--active-ms", telemetry.activeMs);
  count("--last-turn-ms", telemetry.lastTurnMs);
  count("--turns", telemetry.turns);
  text("--usage-session", telemetry.usageSession);
  text("--token-source", telemetry.tokenSource);
  text("--runtime-version", telemetry.runtimeVersion);
  return args;
}

/**
 * @param {{
 *   opts: object,
 *   log?: (line: string, meta?: object) => void,
 *   run?: Function,
 *   runAsync?: Function,
 *   isAlive?: (pid: number) => boolean,
 * }} input
 * @returns {{
 *   loopId: string|null,
 *   register: (input: object) => object,
 *   annotate: (input: object) => object,
 *   annotateAsync: (input: object) => Promise<object>,
 *   close: (input: object) => object,
 *   read: (input: object) => object|null,
 *   reconcile: (input: object) => object,
 * }}
 */
export function createBoardSession(input = {}) {
  const opts = input.opts ?? {};
  const log = typeof input.log === "function" ? input.log : () => {};
  const run = typeof input.run === "function" ? input.run : runCli;
  const runAsync =
    typeof input.runAsync === "function"
      ? input.runAsync
      : typeof input.run === "function"
        ? (...args) => Promise.resolve(input.run(...args))
        : runCliAsync;
  const isAlive = typeof input.isAlive === "function" ? input.isAlive : isProcessAlive;
  // A stable `loop.id` in the state directory is the loop's identity; a state
  // directory written before the id existed falls back to its absolute path.
  // Two boards on one machine must not close each other's rows.
  const stateDir = typeof opts.state === "string" && opts.state !== "" ? resolve(dirname(opts.state)) : null;
  const storedLoopId = (() => {
    if (stateDir === null) return null;
    try {
      const id = readFileSync(join(stateDir, "loop.id"), "utf8").trim();
      return id === "" ? null : id;
    } catch {
      return null;
    }
  })();
  const loopId = storedLoopId ?? stateDir;
  const bounded = {
    ...opts,
    cliTimeoutMs: Math.min(
      Number(opts.cliTimeoutMs ?? BOARD_SESSION_CLI_TIMEOUT_MS),
      BOARD_SESSION_CLI_TIMEOUT_MS,
    ),
  };
  let warned = false;

  /**
   * @param {object} result
   * @param {{ignore?: string[]}} [options]
   */
  function handleCallResult(result, options = {}) {
    if (result?.ok === true) return result;
    const ignored = Array.isArray(options.ignore) ? options.ignore : [];
    if (ignored.includes(result?.code)) return result;
    if (!warned) {
      warned = true;
      log(`board session: ${result?.error ?? "board write failed"} — continuing without a row`, {
        level: "warn",
      });
    }
    return result;
  }

  /**
   * @param {string[]} args
   * @param {{ignore?: string[]}} [options]
   */
  function call(args, options = {}) {
    if (opts.dryRun === true) return { ok: true, dryRun: true };
    const result = run(bounded, BOARD_ACTOR_ID, args, { actorKind: SYSTEM_KIND });
    return handleCallResult(result, options);
  }

  /**
   * Non-blocking counterpart to `call` for periodic mid-turn telemetry syncs
   * so a slow board never stalls the pool's event loop.
   *
   * @param {string[]} args
   * @param {{ignore?: string[]}} [options]
   */
  async function callAsync(args, options = {}) {
    if (opts.dryRun === true) return { ok: true, dryRun: true };
    const result = await runAsync(bounded, BOARD_ACTOR_ID, args, {
      actorKind: SYSTEM_KIND,
      timeoutMs: bounded.cliTimeoutMs,
    });
    return handleCallResult(result, options);
  }

  /**
   * Run one session row as `running` (or refresh it for the new round).
   *
   * @param {{card: string, seg: string, owner: string, ownerKind?: string|null, phase?: string|null, pid?: number|null, round?: number, generation?: number, planMode?: string|null, carry?: string|null, meta?: object, telemetry?: object}} input
   */
  function register(input = {}) {
    const card = String(input.card ?? "");
    const seg = String(input.seg ?? "");
    const owner = String(input.owner ?? "").trim();
    if (card === "" || seg === "" || owner === "") {
      return { ok: false, skipped: true, error: "a session row needs a card, a segment and an owner" };
    }
    const round = Number(input.round ?? 1);
    const generation = Number(input.generation ?? 1);
    const ownerKind = String(input.ownerKind ?? "").trim();
    const args = [
      "session",
      "set",
      card,
      "--seg",
      seg,
      "--owner",
      owner,
      "--owner-kind",
      ownerKind === "" ? "system" : ownerKind,
    ];
    if (typeof input.phase === "string" && input.phase !== "") args.push("--phase", input.phase);
    const pid = Number(input.pid);
    if (Number.isInteger(pid) && pid > 1) args.push("--pid", String(pid));
    // The goal is visible in the drawer without reading `meta`.
    args.push("--goal", `${seg} session for ${card} — round ${Number.isFinite(round) ? round : 1}`);
    if (typeof input.requestedModel === "string" && input.requestedModel.trim() !== "") {
      args.push("--requested-model", input.requestedModel.trim());
    }
    if (typeof input.routingRuleId === "string" && input.routingRuleId.trim() !== "") {
      args.push("--routing-rule-id", input.routingRuleId.trim());
    }
    if (typeof input.routingReason === "string" && input.routingReason.trim() !== "") {
      args.push("--routing-reason", input.routingReason.trim());
    }
    args.push("--meta", `kind=${BOARD_SESSION_META_KIND}`);
    if (loopId !== null) args.push("--meta", `loop=${loopId}`);
    args.push("--meta", `round=${Number.isFinite(round) ? round : 1}`);
    args.push("--meta", `generation=${Number.isFinite(generation) ? generation : 1}`);
    if (typeof input.planMode === "string" && input.planMode !== "") {
      args.push("--meta", `plan_mode=${input.planMode}`);
    }
    if (typeof input.carry === "string" && input.carry !== "") {
      args.push("--meta", `carry=${input.carry}`);
    }
    args.push(...metaArgs(input.meta));
    args.push(...telemetryArgs(input.telemetry));
    return call(args);
  }

  /**
   * Write the runtime's own conversation id onto a row that had to be
   * registered before the conversation existed.
   *
   * Claude reports its session id on the first turn's `init` event, after the
   * row is already `running`; this is the second, one-shot write that carries
   * it. The identity, segment, phase and pid are repeated because a
   * re-registration that omits a field would blank it — `--goal` is the one
   * field deliberately left out, since the board keeps the recorded sentence.
   *
   * @param {{card: string, seg: string, owner: string, ownerKind?: string|null, phase?: string|null, pid?: number|null, meta?: object, telemetry?: object}} input
   */
  /** Shared argv builder for sync and async session-row annotations. */
  function buildAnnotateArgs(input = {}) {
    const card = String(input.card ?? "");
    const seg = String(input.seg ?? "");
    const owner = String(input.owner ?? "").trim();
    if (card === "" || seg === "" || owner === "") {
      return { ok: false, skipped: true, error: "a session row needs a card, a segment and an owner" };
    }
    const ownerKind = String(input.ownerKind ?? "").trim();
    const args = [
      "session",
      "set",
      card,
      "--seg",
      seg,
      "--owner",
      owner,
      "--owner-kind",
      ownerKind === "" ? "system" : ownerKind,
    ];
    if (typeof input.phase === "string" && input.phase !== "") args.push("--phase", input.phase);
    const pid = Number(input.pid);
    if (Number.isInteger(pid) && pid > 1) args.push("--pid", String(pid));
    args.push(...metaArgs(input.meta));
    args.push(...telemetryArgs(input.telemetry));
    return { ok: true, args };
  }

  function annotate(input = {}) {
    const built = buildAnnotateArgs(input);
    if (built.ok !== true) return built;
    return call(built.args);
  }

  /**
   * Asynchronous counterpart to `annotate` for throttled mid-turn telemetry
   * refreshes (`active_ms` and cumulative token usage) while a turn runs.
   *
   * @param {{card: string, seg: string, owner: string, ownerKind?: string|null, phase?: string|null, pid?: number|null, meta?: object, telemetry?: object}} input
   */
  async function annotateAsync(input = {}) {
    const built = buildAnnotateArgs(input);
    if (built.ok !== true) return built;
    return callAsync(built.args);
  }

  /**
   * Close the row by its natural key. A row that was never registered (the
   * board was down at the start of the turn) answers `NOT_FOUND`; that is not a
   * failure worth a line.
   *
   * `meta` is the settle analytics' carrier (`closeAnalyticsMeta`) — the only
   * place the observation keys ride; the reaper's close passes none.
   *
   * @param {{card: string, seg: string, owner: string, ownerKind?: string|null, failed?: boolean, meta?: object, telemetry?: object}} input
   */
  function close(input = {}) {
    const card = String(input.card ?? "");
    const seg = String(input.seg ?? "");
    const owner = String(input.owner ?? "").trim();
    if (card === "" || seg === "" || owner === "") {
      return { ok: false, skipped: true, error: "a session row needs a card, a segment and an owner" };
    }
    const ownerKind = typeof input.ownerKind === "string" ? input.ownerKind.trim() : "";
    const args = ["session", "close", card, "--seg", seg, "--owner", owner];
    if (ownerKind !== "") args.push("--owner-kind", ownerKind);
    if (input.failed === true) args.push("--failed");
    // The analytics keys (TP-0611) join the close's meta merge...
    args.push(...metaArgs(input.meta));
    // ...and the final snapshot merges with the close: the board keeps any
    // value the pool did not observe (0013, plan §6.2).
    args.push(...telemetryArgs(input.telemetry));
    return call(args, { ignore: [ERROR_CODE.NOT_FOUND] });
  }

  /**
   * Read one card's session row — the cold-start half of the telemetry merge
   * (plan §6.3).
   *
   * The pool prefers its own state file; when a worker record predates the
   * telemetry fields, the board row is the only place the snapshot exists, so
   * one bounded read recovers it instead of restarting the counters at zero.
   * Best effort: a board that is down answers `null`, exactly like every other
   * write here.
   *
   * @param {{card: string, seg: string, owner: string, ownerKind?: string|null}} input
   * @returns {object|null} the wire session row, or null
   */
  function read(input = {}) {
    const card = String(input.card ?? "");
    const seg = String(input.seg ?? "");
    const owner = String(input.owner ?? "").trim();
    if (card === "" || seg === "" || owner === "") return null;
    const ownerKind = typeof input.ownerKind === "string" ? input.ownerKind.trim() : "";
    const listed = call(["session", "list", card, "--json"]);
    if (listed?.ok !== true) return null;
    const rows = Array.isArray(listed.data?.sessions) ? listed.data.sessions : [];
    return (
      rows.find(
        (row) =>
          row?.seg === seg &&
          row?.owner === owner &&
          (ownerKind === "" || row?.owner_kind === ownerKind),
      ) ?? null
    );
  }

  /**
   * Close the rows a dead pool left `running`.
   *
   * Four filters keep this from closing another loop's work: the row must name
   * this state directory, be a card-session row, not be in this pool's live
   * set, and have no live pid. A failed list closes nothing.
   *
   * @param {{liveKeys?: Set<string>, deadline?: number|null}} input
   */
  function reconcile(input = {}) {
    const listed = call(["session", "list", "--status", SESSION_STATUS.RUNNING, "--limit", "1000"]);
    if (listed?.ok !== true) return { ok: false, closed: 0, skipped: 0, failed: 0, timedOut: false };
    const rows = Array.isArray(listed.data?.sessions) ? listed.data.sessions : [];
    const liveKeys = input.liveKeys instanceof Set ? input.liveKeys : new Set();
    const deadline = Number.isFinite(input.deadline) ? Number(input.deadline) : null;
    const currentNow = typeof input.now === "function" ? input.now : Date.now;
    const graceMs = Number.isFinite(input.graceMs)
      ? Math.max(0, Number(input.graceMs))
      : SESSION_REAP_GRACE_MS;
    let closed = 0;
    let skipped = 0;
    let failed = 0;
    let timedOut = false;
    for (const row of rows) {
      if (deadline !== null && currentNow() > deadline) {
        timedOut = true;
        break;
      }
      const meta = row?.meta !== null && typeof row?.meta === "object" ? row.meta : {};
      if (loopId !== null && String(meta.loop ?? "") !== loopId) {
        skipped += 1;
        continue;
      }
      if (String(meta.kind ?? "") !== BOARD_SESSION_META_KIND) {
        skipped += 1;
        continue;
      }
      const taskId = String(row?.task_id ?? "");
      const rowKind = typeof row?.owner_kind === "string" ? row.owner_kind.trim() : "";
      if (
        taskId === "" ||
        liveKeys.has(`${taskId}|${row?.seg}|${row?.owner}`) ||
        (rowKind !== "" && liveKeys.has(`${taskId}|${row?.seg}|${rowKind}|${row?.owner}`))
      ) {
        skipped += 1;
        continue;
      }
      const pid = Number(row?.pid);
      const pidAlive = Number.isInteger(pid) && pid > 1 && isAlive(pid);
      let terminalCard = false;
      if (pidAlive) {
        // TP-0806 — a resident pool child keeps its pid alive across turns, so a
        // terminal card (`done`/`canceled`) past grace is closed instead of
        // skipped while non-terminal or inside-grace rows stay untouched.
        const registeredAt = Date.parse(String(row?.ts ?? ""));
        const pastGrace = Number.isFinite(registeredAt) && currentNow() - registeredAt >= graceMs;
        if (!pastGrace) {
          skipped += 1;
          continue;
        }
        const issue = call(["issue", "get", taskId, "--json"], { ignore: [ERROR_CODE.NOT_FOUND] });
        const taskStatus = issue?.ok === true ? String(issue.data?.task?.status ?? "") : "";
        if (!TERMINAL_STATUSES.includes(taskStatus)) {
          skipped += 1;
          continue;
        }
        terminalCard = true;
      }
      const result = close({
        card: taskId,
        seg: String(row?.seg ?? ""),
        owner: String(row?.owner ?? ""),
        ...(rowKind === "" ? {} : { ownerKind: rowKind }),
        failed: !terminalCard,
      });
      if (result?.ok === true) closed += 1;
      else failed += 1;
    }
    return { ok: true, closed, skipped, failed, timedOut };
  }

  /** Fetch one supplement row by id (used by Pool mailbox hydration). */
  async function getSupplement(id) {
    const cleanId = String(id ?? "").trim();
    if (cleanId === "") return { ok: false, error: "supplement id is required" };
    return callAsync(["supplement", "get", cleanId, "--json"], { ignore: [ERROR_CODE.NOT_FOUND] });
  }

  /** List supplements for a card/run (used on startup/periodic reconcile for missed SSE frames). */
  async function listSupplements(card, filter = {}) {
    const ref = String(card ?? "").trim();
    if (ref === "") return { ok: false, error: "card ref is required" };
    const args = ["supplement", "list", ref, "--json"];
    if (typeof filter.sessionId === "string" && filter.sessionId !== "") {
      args.push("--session", filter.sessionId);
    }
    if (Number.isInteger(filter.dispatchGen) && filter.dispatchGen >= 1) {
      args.push("--dispatch-gen", String(filter.dispatchGen));
    }
    if (typeof filter.status === "string" && filter.status !== "") {
      args.push("--status", filter.status);
    }
    return callAsync(args);
  }

  /** Record a delivery receipt under `system:Board` identity. */
  async function recordSupplementReceipt(input = {}) {
    const id = String(input.id ?? "").trim();
    const status = String(input.status ?? "").trim();
    const dispatchGen = Number(input.dispatchGen);
    if (id === "" || status === "" || !Number.isInteger(dispatchGen) || dispatchGen < 1) {
      return { ok: false, error: "supplement receipt needs id, status and dispatchGen" };
    }
    const args = [
      "supplement",
      "receipt",
      id,
      "--status",
      status,
      "--dispatch-gen",
      String(dispatchGen),
      "--json",
    ];
    if (typeof input.reason === "string" && input.reason !== "") {
      args.push("--reason", input.reason);
    }
    if (typeof input.error === "string" && input.error.trim() !== "") {
      args.push("--error", input.error.trim().slice(0, 500));
    }
    if (input.noAttempt === true) {
      args.push("--no-attempt");
    }
    return callAsync(args, {
      ignore: [ERROR_CODE.NOT_FOUND, ERROR_CODE.INVALID_TRANSITION, ERROR_CODE.SESSION_STALE_DISPATCH],
    });
  }

  return {
    loopId,
    register,
    annotate,
    annotateAsync,
    close,
    read,
    reconcile,
    getSupplement,
    listSupplements,
    recordSupplementReceipt,
  };
}
