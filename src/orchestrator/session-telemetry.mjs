/**
 * Session telemetry accumulator, skill-evidence tracker, and board-session
 * lifecycle synchronization for `Session pool`.
 *
 * Extracted from `session.mjs` as a deep internal module: owns conversation-
 * scoped token/cost accounting across native session handoffs, delivery-time
 * skill hashing and deduplication, and `board-session.mjs` registration,
 * annotation, closure, and reconciliation.
 *
 * Node builtins only; no network, no dependencies.
 */

import { rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { ROLE_LANE, SESSION_STATUS } from "../foundation/board-vocabulary.mjs";
import { STATE_FILES } from "../foundation/loop-state.mjs";
import {
  closeAnalyticsMeta,
  createBoardSession,
  NATIVE_SESSION_META_BRANCH,
  NATIVE_SESSION_META_CAN_SUPPLEMENT,
  NATIVE_SESSION_META_CWD,
  NATIVE_SESSION_META_ID,
} from "./board-session.mjs";
import { readJsonFile } from "./loop-store.mjs";
import { buildSkillCatalog, catalogHasSkill, resolveSkillPath } from "./skill-catalog.mjs";
import { roundOf } from "./worker-session.mjs";

export const SKILL_SOURCES = Object.freeze(["host-inject", "opener", "slash", "skill-tool", "file-read"]);
export const SKILL_EVIDENCE_LIMIT = 100;

/**
 * Default throttle interval for mid-turn live telemetry refreshes (sessions.state.json
 * on streaming `usage` bursts and async board `session set` syncs). `opts.telemetrySyncMs`
 * is a test seam, never a configuration key.
 */
export const TELEMETRY_SYNC_MS = 30_000;

/** Compact fingerprint so unchanged snapshots skip redundant board writes. */
function boardSyncFingerprint(telemetry) {
  if (telemetry === null || telemetry === undefined) return "";
  return JSON.stringify([
    telemetry.usageSession ?? null,
    telemetry.activeMs ?? null,
    telemetry.turns ?? null,
    telemetry.tokensInput ?? null,
    telemetry.tokensOutput ?? null,
    telemetry.tokensCacheRead ?? null,
    telemetry.tokensCacheWrite ?? null,
    telemetry.costUsd ?? null,
    telemetry.tokenSource ?? null,
    telemetry.runtimeVersion ?? null,
    telemetry.models ?? [],
    Array.isArray(telemetry.skills) ? telemetry.skills.length : 0,
  ]);
}

/** @param {() => number} now */
function nowIso(now) {
  return new Date(now()).toISOString();
}

/** @param {object} entry */
export function boardSegmentOf(entry) {
  return entry.role === "reviewer" ? "reviewer" : ROLE_LANE.WORKER;
}

/**
 * The runtime's own conversation id, once the handle has one.
 *
 * @param {object} entry
 * @returns {string|null}
 */
export function nativeSessionIdOf(entry) {
  const id = entry.handle?.sessionId ?? entry.sessionId ?? null;
  return typeof id === "string" && id.trim() !== "" ? id : null;
}

/** A stored counter: a non-negative integer, or `null` when unknown. */
export function telemetryCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/** A stored amount (the cost estimate): a non-negative finite number, or `null`. */
export function telemetryAmount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The drawer's session metadata: the directory the conversation runs in, the
 * lane branch it is checked out on, and the runtime's own conversation id.
 *
 * @param {object} entry
 * @param {string|null} nativeSessionId
 */
export function nativeSessionMeta(entry, nativeSessionId) {
  const meta = {};
  if (typeof entry.cwd === "string" && entry.cwd !== "") meta[NATIVE_SESSION_META_CWD] = entry.cwd;
  const branch = entry.worker?.branch;
  if (typeof branch === "string" && branch !== "") meta[NATIVE_SESSION_META_BRANCH] = branch;
  if (nativeSessionId !== null) meta[NATIVE_SESSION_META_ID] = nativeSessionId;
  return Object.keys(meta).length === 0 ? undefined : meta;
}

/** A blank telemetry accumulator — one per `usage_session`. */
export function blankTelemetry() {
  return {
    usageSession: null,
    startedAt: null,
    activeMs: 0,
    turns: 0,
    lastTurnMs: null,
    models: [],
    roleSkill: null,
    roleSkillSource: null,
    tokensInput: null,
    tokensOutput: null,
    tokensCacheRead: null,
    tokensCacheWrite: null,
    costUsd: null,
    tokenSource: null,
    runtimeVersion: null,
    skills: [],
  };
}

/**
 * Switch the accumulator to the runtime's current conversation.
 *
 * A different native id is a **new conversation**: the counters restart, the
 * start stamp is this dispatch, and only the lane-scoped role skill survives.
 *
 * @param {object} telemetry
 * @param {string|null} nativeSessionId
 * @param {() => number} [now]
 */
export function advanceUsageSession(telemetry, nativeSessionId, now = Date.now) {
  if (typeof nativeSessionId !== "string" || nativeSessionId === "") return telemetry;
  if (telemetry.usageSession === null || telemetry.usageSession === undefined) {
    telemetry.usageSession = nativeSessionId;
    return telemetry;
  }
  if (telemetry.usageSession === nativeSessionId) return telemetry;
  const reset = blankTelemetry();
  reset.usageSession = nativeSessionId;
  reset.startedAt = nowIso(now);
  reset.roleSkill = telemetry.roleSkill;
  reset.roleSkillSource = telemetry.roleSkillSource;
  return reset;
}

/** The accumulator as the board write's telemetry object (unknowns omitted). */
export function telemetryForBoard(telemetry) {
  if (telemetry === null || telemetry === undefined) return undefined;
  return {
    usageSession: telemetry.usageSession ?? undefined,
    models: Array.isArray(telemetry.models) && telemetry.models.length > 0 ? [...telemetry.models] : undefined,
    roleSkill: telemetry.roleSkill ?? undefined,
    roleSkillSource: telemetry.roleSkillSource ?? undefined,
    skills:
      Array.isArray(telemetry.skills) && telemetry.skills.length > 0
        ? telemetry.skills.map((skill) => ({ ...skill }))
        : undefined,
    startedAt: telemetry.startedAt ?? undefined,
    activeMs: Number.isInteger(telemetry.activeMs) ? telemetry.activeMs : undefined,
    lastTurnMs: Number.isInteger(telemetry.lastTurnMs) ? telemetry.lastTurnMs : undefined,
    turns: Number.isInteger(telemetry.turns) ? telemetry.turns : undefined,
    tokensInput: telemetryCount(telemetry.tokensInput) ?? undefined,
    tokensOutput: telemetryCount(telemetry.tokensOutput) ?? undefined,
    tokensCacheRead: telemetryCount(telemetry.tokensCacheRead) ?? undefined,
    tokensCacheWrite: telemetryCount(telemetry.tokensCacheWrite) ?? undefined,
    costUsd: telemetryAmount(telemetry.costUsd) ?? undefined,
    tokenSource: telemetry.tokenSource ?? undefined,
    runtimeVersion: telemetry.runtimeVersion ?? undefined,
  };
}

/**
 * Create the stateful telemetry and board-session coordinator for a pool.
 *
 * @param {{
 *   opts: object,
 *   stateDir: string,
 *   kindHome?: string,
 *   sessions: Map<string, object>,
 *   boardSession?: object,
 *   isAlive?: (pid: number) => boolean,
 *   now?: () => number,
 *   log?: (line: string, meta?: object) => void,
 *   persistState?: () => unknown,
 * }} deps
 */
export function createSessionTelemetry(deps) {
  const {
    opts,
    stateDir,
    kindHome = opts?.home,
    sessions,
    boardSession = null,
    isAlive,
    now = Date.now,
    log = () => {},
    persistState = () => {},
  } = deps;

  let skillEvidenceWarned = false;
  const telemetrySyncMs = Math.max(1, Number(opts?.telemetrySyncMs ?? TELEMETRY_SYNC_MS));
  /**
   * In-flight turn duration & throttle state per live session entry.
   * Kept out of `worker.telemetry` so `sessions.state.json` keeps its exact
   * schema and mid-turn snapshots compute `baseActiveMs + elapsed` without
   * double-counting on turn settlement.
   */
  const activeTurns = new WeakMap();

  /** Re-anchor an active turn when `advanceUsageSession` replaces telemetry mid-turn. */
  function reconcileActiveTurnTelemetry(turn, telemetry) {
    if (turn.telemetryRef === telemetry) return false;
    turn.telemetryRef = telemetry;
    turn.baseActiveMs =
      Number.isInteger(telemetry.activeMs) && telemetry.activeMs >= 0 ? telemetry.activeMs : 0;
    const parsedStart =
      typeof telemetry.startedAt === "string" ? Date.parse(telemetry.startedAt) : Number.NaN;
    turn.startedAt = Number.isFinite(parsedStart) ? parsedStart : now();
    return true;
  }

  /**
   * Begin tracking live duration & throttled syncs for one in-flight turn.
   * Idempotent for the same entry so retries inside one turn never reset `baseActiveMs`.
   */
  function beginTurnTelemetry(entry, startedAt = now()) {
    const telemetry = sessionTelemetryOf(entry);
    if (telemetry === null) return null;
    const existing = activeTurns.get(entry);
    if (existing !== undefined) {
      reconcileActiveTurnTelemetry(existing, telemetry);
      return existing;
    }
    const startMs = Number.isFinite(startedAt) ? startedAt : now();
    const currentTime = now();
    const baseActiveMs =
      Number.isInteger(telemetry.activeMs) && telemetry.activeMs >= 0 ? telemetry.activeMs : 0;
    const turn = {
      startedAt: startMs,
      baseActiveMs,
      telemetryRef: telemetry,
      lastPersistAt: currentTime,
      lastBoardSyncAt: currentTime,
      lastSyncedKey: boardSyncFingerprint(telemetry),
    };
    activeTurns.set(entry, turn);
    return turn;
  }

  /**
   * Refresh `telemetry.activeMs` from the active turn's baseline + elapsed wall clock.
   * Monotonic (`Math.max`) so repeated samples never regress or double-count.
   */
  function sampleActiveTurnDuration(entry) {
    const turn = activeTurns.get(entry);
    if (turn === undefined) return false;
    const telemetry = sessionTelemetryOf(entry);
    if (telemetry === null) return false;
    reconcileActiveTurnTelemetry(turn, telemetry);
    const elapsed = Math.max(0, Math.round(now() - turn.startedAt));
    const current =
      Number.isInteger(telemetry.activeMs) && telemetry.activeMs >= 0 ? telemetry.activeMs : 0;
    const nextActiveMs = Math.max(turn.baseActiveMs + elapsed, current);
    if (nextActiveMs === telemetry.activeMs) return false;
    telemetry.activeMs = nextActiveMs;
    return true;
  }

  /**
   * Throttled mid-turn flush: updates `activeMs`, persists `sessions.state.json`,
   * and pushes one non-blocking `boardSession.annotateAsync` when due and changed.
   */
  function syncLiveTurnTelemetry(entry, options = {}) {
    const turn = activeTurns.get(entry);
    if (turn === undefined) return false;
    const telemetry = sessionTelemetryOf(entry);
    if (telemetry === null) return false;
    const currentTime = now();
    const minInterval = Number.isFinite(options.minIntervalMs)
      ? Math.max(0, options.minIntervalMs)
      : telemetrySyncMs;
    const persistDue = options.force === true || currentTime - turn.lastPersistAt >= minInterval;
    const boardDue = options.force === true || currentTime - turn.lastBoardSyncAt >= minInterval;
    if (!persistDue && !boardDue) return false;

    sampleActiveTurnDuration(entry);

    let acted = false;
    if (persistDue) {
      turn.lastPersistAt = currentTime;
      persistState();
      acted = true;
    }

    if (
      boardDue &&
      opts.dryRun !== true &&
      boardSession !== null &&
      entry.boardSession?.status === SESSION_STATUS.RUNNING &&
      entry.boardSession.syncInFlight !== true
    ) {
      const nativeSessionId = nativeSessionIdOf(entry);
      const nextKey = boardSyncFingerprint(telemetry);
      if (nextKey !== turn.lastSyncedKey) {
        turn.lastBoardSyncAt = currentTime;
        entry.boardSession.syncInFlight = true;
        const payload = {
          card: entry.worker?.card ?? null,
          seg: entry.boardSession.seg,
          owner: entry.worker?.agent ?? null,
          ownerKind: entry.actorKind,
          phase: entry.boardSession.seg,
          pid: entry.handle?.pid ?? null,
          meta: nativeSessionMeta(entry, nativeSessionId),
          telemetry: telemetryForBoard(telemetry),
        };
        const syncOp =
          typeof boardSession.annotateAsync === "function"
            ? boardSession.annotateAsync(payload)
            : Promise.resolve(boardSession.annotate(payload));
        const pending = Promise.resolve(syncOp)
          .then((result) => {
            if (result?.ok === true) {
              turn.lastSyncedKey = nextKey;
              if (entry.boardSession !== undefined) {
                if (nativeSessionId !== null) entry.boardSession.nativeSessionId = nativeSessionId;
                entry.boardSession.models = telemetry.models.join("|");
                entry.boardSession.runtimeVersion = telemetry.runtimeVersion ?? null;
              }
            }
          })
          .catch((err) => {
            log(`session: ${entry.key} live telemetry board sync failed: ${err?.message ?? String(err)}`, {
              level: "warn",
            });
          })
          .finally(() => {
            if (entry.boardSession !== undefined) {
              entry.boardSession.syncInFlight = false;
              if (entry.boardSession.syncPromise === pending) {
                entry.boardSession.syncPromise = null;
              }
            }
          });
        entry.boardSession.syncPromise = pending;
        acted = true;
      }
    }
    return acted;
  }

  /**
   * Settle an active turn's duration and turn count without double-counting
   * any mid-turn `sampleActiveTurnDuration` snapshots.
   */
  function finishTurnTelemetry(entry, durationMs) {
    const telemetry = sessionTelemetryOf(entry);
    const turn = activeTurns.get(entry);
    activeTurns.delete(entry);
    if (telemetry === null) return false;
    const fallbackMs = Math.max(0, Math.round(Number.isFinite(durationMs) ? durationMs : 0));
    let finalTurnMs = fallbackMs;
    let baseActiveMs =
      Number.isInteger(telemetry.activeMs) && telemetry.activeMs >= 0 ? telemetry.activeMs : 0;
    if (turn !== undefined) {
      const switched = reconcileActiveTurnTelemetry(turn, telemetry);
      baseActiveMs = turn.baseActiveMs;
      finalTurnMs = switched ? Math.max(0, Math.round(now() - turn.startedAt)) : fallbackMs;
    }
    const current =
      Number.isInteger(telemetry.activeMs) && telemetry.activeMs >= 0 ? telemetry.activeMs : 0;
    telemetry.lastTurnMs = finalTurnMs;
    telemetry.activeMs = Math.max(baseActiveMs + finalTurnMs, current);
    telemetry.turns = (Number.isInteger(telemetry.turns) && telemetry.turns >= 0 ? telemetry.turns : 0) + 1;
    return true;
  }

  /** Wait for any in-flight async board sync so `session close` always orders last. */
  async function drainBoardSessionSync(entry) {
    const pending = entry?.boardSession?.syncPromise ?? null;
    if (pending !== null) await pending;
  }

  /** The skill catalog for this lane, rebuilt at each dispatch. */
  function skillCatalogOf(entry) {
    if (entry?.skillCatalog !== undefined) return entry.skillCatalog;
    const catalog = buildSkillCatalog({
      home: kindHome,
      cwd: entry?.cwd ?? null,
      actorKind: entry?.actorKind ?? opts.actorKind,
      log,
    });
    if (entry !== null && entry !== undefined) entry.skillCatalog = catalog;
    return catalog;
  }

  /** The delivery-time content fingerprint for one skill name. */
  function deliveryHashOf(catalog, name) {
    const hit = catalog?.byName?.get(name);
    if (hit === undefined || typeof catalog?.dirHash !== "function") return null;
    return catalog.dirHash(dirname(hit.path)) ?? null;
  }

  /** Recover the snapshot from the board row on upgrade. */
  function adoptBoardTelemetry(entry) {
    if (boardSession === null) return null;
    const owner = String(entry.worker?.agent ?? "").trim();
    const card = entry.worker?.card ?? null;
    if (owner === "" || card === null) return null;
    const row = boardSession.read({
      card,
      seg: boardSegmentOf(entry),
      owner,
      ownerKind: entry.actorKind ?? null,
    });
    const snapshot = row?.telemetry;
    if (snapshot === null || typeof snapshot !== "object") return null;
    const duration = snapshot.duration ?? {};
    const tokens = snapshot.tokens ?? {};
    return {
      usageSession: snapshot.usage_session ?? null,
      startedAt: duration.started_at ?? null,
      activeMs: Number.isInteger(duration.active_ms) ? duration.active_ms : 0,
      turns: Number.isInteger(duration.turns) ? duration.turns : 0,
      lastTurnMs: Number.isInteger(duration.last_turn_ms) ? duration.last_turn_ms : null,
      models: Array.isArray(snapshot.models) ? [...snapshot.models] : [],
      roleSkill: snapshot.role_skill ?? null,
      roleSkillSource: snapshot.role_skill_source ?? null,
      tokensInput: telemetryCount(tokens.input),
      tokensOutput: telemetryCount(tokens.output),
      tokensCacheRead: telemetryCount(tokens.cache_read),
      tokensCacheWrite: telemetryCount(tokens.cache_write),
      costUsd: telemetryAmount(snapshot.cost_usd),
      tokenSource: snapshot.token_source ?? null,
      runtimeVersion: snapshot.runtime_version ?? null,
      skills: Array.isArray(snapshot.skills) ? snapshot.skills.map((skill) => ({ ...skill })) : [],
    };
  }

  /** The entry's telemetry accumulator, created on first use. */
  function sessionTelemetryOf(entry, options = {}) {
    if (entry?.worker === undefined || entry.worker === null) return null;
    const stored = entry.worker.telemetry;
    if (stored !== null && typeof stored === "object") {
      if (!Array.isArray(stored.models)) stored.models = [];
      if (!Array.isArray(stored.skills)) stored.skills = [];
      return stored;
    }
    const nativeId = nativeSessionIdOf(entry);
    const recovered = options.adopt === true && nativeId !== null ? adoptBoardTelemetry(entry) : null;
    const telemetry = recovered ?? blankTelemetry();
    entry.worker.telemetry = telemetry;
    return telemetry;
  }

  /** Add one structured observation to the conversation's skill evidence. */
  function recordSkillEvidence(entry, observation) {
    if (observation === null || typeof observation !== "object") return false;
    if (observation.failed === true) return false;
    const source = observation.source;
    if (!SKILL_SOURCES.includes(source)) return false;
    const telemetry = sessionTelemetryOf(entry);
    if (telemetry === null) return false;
    const catalog = skillCatalogOf(entry);

    let name;
    let catalogHit;
    if (source === "file-read") {
      if (typeof observation.path !== "string" || observation.path.trim() === "") return false;
      if (observation.catalog === false) {
        name = isAbsolute(observation.path)
          ? resolve(observation.path)
          : resolve(entry.cwd ?? process.cwd(), observation.path);
        catalogHit = false;
      } else {
        const resolved = resolveSkillPath(catalog, observation.path, entry.cwd);
        if (resolved.name === "") return false;
        name = resolved.name;
        catalogHit = resolved.catalog;
      }
    } else {
      name = typeof observation.name === "string" ? observation.name.trim() : "";
      if (name === "") return false;
      catalogHit = catalogHasSkill(catalog, name);
      if (source === "slash" && !catalogHit) return false;
    }

    if (!Array.isArray(telemetry.skills)) telemetry.skills = [];
    let skill = telemetry.skills.find((candidate) => candidate.name === name);
    if (skill === undefined) {
      if (telemetry.skills.length >= SKILL_EVIDENCE_LIMIT) {
        if (!skillEvidenceWarned) {
          skillEvidenceWarned = true;
          log(`session: skill evidence capped at ${SKILL_EVIDENCE_LIMIT} names — later loads are not recorded`, {
            level: "debug",
            event: "skill_evidence_capped",
          });
        }
        return false;
      }
      skill = {
        name,
        sources: [],
        invocations: 0,
        reads: 0,
        partial_reads: 0,
        last_at: null,
        via: [],
        catalog: true,
        hash: null,
      };
      telemetry.skills.push(skill);
    }
    if (skill.hash === null) {
      const hash = observation.hash ?? deliveryHashOf(catalog, name);
      if (hash !== null) skill.hash = hash;
    }
    if (!skill.sources.includes(source)) skill.sources.push(source);
    if (source === "skill-tool" || source === "slash") {
      skill.invocations += 1;
    } else if (source === "file-read") {
      skill.reads += 1;
      if (observation.partial === true) skill.partial_reads += 1;
    }
    const via = observation.via === "subagent" ? "subagent" : "main";
    if (!skill.via.includes(via)) skill.via.push(via);
    skill.last_at = nowIso(now);
    if (catalogHit === false) skill.catalog = false;
    return true;
  }

  /** Fold one adapter `usage` event into the accumulator. */
  function applyUsageEvent(entry, event) {
    if (event === null || typeof event !== "object") return false;
    let telemetry = sessionTelemetryOf(entry);
    if (telemetry === null) return false;
    const advanced = advanceUsageSession(telemetry, event.sessionId, now);
    if (advanced !== telemetry) {
      telemetry = advanced;
      entry.worker.telemetry = telemetry;
    }
    const tokens = event.tokens !== null && typeof event.tokens === "object" ? event.tokens : {};
    const cumulative = event.cumulative !== false;
    const readings = [
      ["tokensInput", telemetryCount(tokens.input)],
      ["tokensOutput", telemetryCount(tokens.output)],
      ["tokensCacheRead", telemetryCount(tokens.cacheRead)],
      ["tokensCacheWrite", telemetryCount(tokens.cacheWrite)],
    ];
    const cost = telemetryAmount(event.costUsd);
    if (readings.every(([, value]) => value === null) && cost === null) return false;
    if (
      cumulative &&
      readings.every(([, value]) => value === null || value === 0) &&
      (cost === null || cost === 0)
    ) {
      return false;
    }
    const models = Array.isArray(event.models) ? event.models : [];
    if (cumulative) {
      const set = models
        .filter((name) => typeof name === "string" && name.trim() !== "")
        .map((name) => name.trim());
      if (set.length > 0) telemetry.models = [...new Set(set)];
    } else {
      for (const value of models) {
        if (typeof value !== "string" || value.trim() === "") continue;
        const model = value.trim();
        if (!telemetry.models.includes(model)) telemetry.models.push(model);
      }
    }
    for (const [field, value] of readings) {
      if (value === null) continue;
      if (cumulative) telemetry[field] = value;
      else telemetry[field] = (Number.isInteger(telemetry[field]) ? telemetry[field] : 0) + value;
    }
    if (cost !== null) {
      if (cumulative) telemetry.costUsd = cost;
      else telemetry.costUsd = (typeof telemetry.costUsd === "number" ? telemetry.costUsd : 0) + cost;
    }
    if (typeof event.tokenSource === "string" && event.tokenSource !== "") {
      telemetry.tokenSource = event.tokenSource;
    }
    if (typeof event.runtimeVersion === "string" && event.runtimeVersion !== "") {
      telemetry.runtimeVersion = event.runtimeVersion;
    }
    if (activeTurns.has(entry)) {
      syncLiveTurnTelemetry(entry);
    } else {
      persistState();
    }
    return true;
  }

  /** The snapshot to write at register: what is known before the turn plus role skill. */
  function prepareBoardTelemetry(entry, job) {
    let telemetry = sessionTelemetryOf(entry, { adopt: true });
    if (telemetry === null) return null;
    telemetry = advanceUsageSession(telemetry, nativeSessionIdOf(entry), now);
    if (telemetry.startedAt === null || telemetry.startedAt === undefined) {
      telemetry.startedAt = nowIso(now);
    }
    entry.skillCatalog = buildSkillCatalog({
      home: kindHome,
      cwd: entry.cwd,
      actorKind: entry.actorKind ?? opts.actorKind,
      log,
    });
    entry.worker.telemetry = telemetry;
    const name = job?.skill?.name;
    if (typeof name === "string" && name !== "") {
      telemetry.roleSkill = name;
      telemetry.roleSkillSource = job.skill.source ?? null;
      recordSkillEvidence(entry, {
        source: typeof telemetry.roleSkillSource === "string" ? telemetry.roleSkillSource : "host-inject",
        name,
        via: "main",
        hash: job.skill.fingerprint || undefined,
      });
    }
    return telemetry;
  }

  /** Register the board-visible row for the turn that is about to run. */
  function registerBoardSession(entry, row, job = null) {
    if (opts.dryRun === true || boardSession === null) return;
    if (entry.boardSession?.status === SESSION_STATUS.RUNNING) return;
    const owner = String(entry.worker?.agent ?? "").trim();
    if (owner === "") {
      log(`session: ${entry.key} has no agent — no board session row is written`, { level: "warn" });
      return;
    }
    const seg = boardSegmentOf(entry);
    const round =
      entry.role === "reviewer"
        ? Number(entry.worker?.reviewRound ?? row?.review_round ?? roundOf(row))
        : roundOf(row);
    const nativeSessionId = nativeSessionIdOf(entry);
    const telemetry = prepareBoardTelemetry(entry, job);
    const canSupplement = typeof entry.handle?.capabilities?.supplement === "function";
    const baseMeta = nativeSessionMeta(entry, nativeSessionId) ?? {};
    const registerMeta = {
      ...baseMeta,
      [NATIVE_SESSION_META_CAN_SUPPLEMENT]: canSupplement ? "true" : "false",
    };
    const registered = boardSession.register({
      card: row?.card ?? entry.worker?.card ?? null,
      seg,
      owner,
      ownerKind: entry.actorKind,
      phase: seg,
      pid: entry.handle?.pid ?? null,
      round,
      generation: entry.worker?.generation ?? 1,
      planMode: entry.worker?.planMode ?? "fresh",
      carry: entry.worker?.resumeState ?? null,
      requestedModel: entry.worker?.requestedModel ?? row?.requested_model ?? null,
      routingRuleId: entry.worker?.routingRuleId ?? row?.routing_rule_id ?? null,
      routingReason: entry.worker?.routingReason ?? row?.routing_reason ?? null,
      meta: registerMeta,
      telemetry: telemetryForBoard(telemetry),
    });
    if (registered.ok === true) {
      const wireSession = registered.data?.session ?? null;
      const boardSessionId =
        typeof wireSession?.id === "string" && wireSession.id !== "" ? wireSession.id : null;
      const rawGen = Number(wireSession?.dispatch_gen);
      const boardDispatchGen = Number.isInteger(rawGen) && rawGen >= 1 ? rawGen : 1;
      entry.boardSession = {
        seg,
        status: SESSION_STATUS.RUNNING,
        boardSessionId,
        boardDispatchGen,
        canSupplement,
        nativeSessionId,
        models: telemetry?.models?.join("|") ?? "",
        runtimeVersion: telemetry?.runtimeVersion ?? null,
        syncInFlight: false,
        syncPromise: null,
      };
      const turn = activeTurns.get(entry);
      if (turn !== undefined) {
        turn.lastBoardSyncAt = now();
        turn.lastSyncedKey = boardSyncFingerprint(telemetry);
      }
    }
  }

  /** Publish the runtime conversation id and model/version learned on `init`. */
  function annotateBoardSession(entry) {
    if (opts.dryRun === true || boardSession === null) return;
    if (entry.boardSession?.status !== SESSION_STATUS.RUNNING) return;
    const nativeSessionId = nativeSessionIdOf(entry);
    if (nativeSessionId === null) return;
    let telemetry = sessionTelemetryOf(entry);
    if (telemetry === null) return;
    const advanced = advanceUsageSession(telemetry, nativeSessionId, now);
    if (advanced !== telemetry) {
      telemetry = advanced;
      entry.worker.telemetry = telemetry;
      persistState();
    }
    const modelsKey = telemetry.models.join("|");
    const runtimeKey = telemetry.runtimeVersion ?? null;
    const firstId = nativeSessionId !== entry.boardSession.nativeSessionId;
    const modelLearned = modelsKey !== (entry.boardSession.models ?? "");
    const versionLearned = runtimeKey !== (entry.boardSession.runtimeVersion ?? null);
    if (!firstId && !modelLearned && !versionLearned) return;
    const annotated = boardSession.annotate({
      card: entry.worker?.card ?? null,
      seg: entry.boardSession.seg,
      owner: entry.worker?.agent ?? null,
      ownerKind: entry.actorKind,
      phase: entry.boardSession.seg,
      pid: entry.handle?.pid ?? null,
      meta: nativeSessionMeta(entry, nativeSessionId),
      telemetry: telemetryForBoard(telemetry),
    });
    if (annotated.ok === true) {
      entry.boardSession.nativeSessionId = nativeSessionId;
      entry.boardSession.models = modelsKey;
      entry.boardSession.runtimeVersion = runtimeKey;
      const turn = activeTurns.get(entry);
      if (turn !== undefined) {
        turn.lastBoardSyncAt = now();
        turn.lastSyncedKey = boardSyncFingerprint(telemetry);
      }
    }
  }

  /**
   * The settle analytics a turn's close carries (TP-0611) — the roster role
   * that ran the turn, its duration, the cumulative tokens, claude's cost and
   * the outcome, folded into the close's `--meta` keys. Only a settlement
   * passes this: a lifecycle close (shutdown, eviction, generation retirement)
   * and the reaper leave the keys absent, and the aggregation reads that as
   * missing data.
   *
   * @param {object} entry
   * @param {string} outcome the settling branch's own word — a `TURN_OUTCOME` member
   */
  function settleAnalytics(entry, outcome) {
    return closeAnalyticsMeta({
      actorKind: entry?.actorKind ?? null,
      role: entry?.worker?.agentRole ?? entry?.worker?.agent ?? null,
      telemetry: sessionTelemetryOf(entry),
      outcome,
    });
  }

  /**
   * Close the board-session row once per turn.
   * `analytics` is the settlement's meta contribution (`settleAnalytics`) —
   * the one write point of the observation layer's keys.
   */
  function closeBoardSession(entry, status = SESSION_STATUS.CLOSED, analytics) {
    if (boardSession === null || entry?.boardSession?.status !== SESSION_STATUS.RUNNING) return;
    entry.boardSession.status = "closing";
    sampleActiveTurnDuration(entry);
    const telemetry = sessionTelemetryOf(entry);
    boardSession.close({
      card: entry.worker?.card ?? null,
      seg: entry.boardSession.seg,
      owner: entry.worker?.agent ?? null,
      ownerKind: entry.actorKind ?? null,
      failed: status === SESSION_STATUS.FAILED,
      meta: analytics,
      telemetry: telemetryForBoard(telemetry),
    });
    entry.boardSession.status = SESSION_STATUS.CLOSED;
  }

  /** Close board rows this pool did not live to close. */
  async function reconcileBoardSessions(deadline) {
    if (boardSession === null) return { ok: true, closed: 0 };
    const liveKeys = new Set();
    for (const entry of sessions.values()) {
      const taskId = entry.worker?.taskId;
      const owner = entry.worker?.agent;
      if (typeof taskId !== "string" || taskId === "" || typeof owner !== "string" || owner === "") continue;
      const ownerKind = typeof entry.actorKind === "string" ? entry.actorKind.trim() : "";
      liveKeys.add(
        ownerKind === ""
          ? `${taskId}|${boardSegmentOf(entry)}|${owner}`
          : `${taskId}|${boardSegmentOf(entry)}|${ownerKind}|${owner}`,
      );
    }
    const current = await boardSession.reconcile({ loopId: boardSession.loopId, liveKeys, deadline, now });

    const marker = join(stateDir, STATE_FILES.legacyLoopIds);
    const legacy = readJsonFile(marker, null);
    const dirs = Array.isArray(legacy.value)
      ? legacy.value.filter((dir) => typeof dir === "string" && dir !== "")
      : [];
    let legacyOk = current.ok === true;
    for (const dir of dirs) {
      const previous = createBoardSession({
        opts: { ...opts, state: join(dir, STATE_FILES.supervisor) },
        log,
        isAlive,
      });
      const outcome = await previous.reconcile({ loopId: previous.loopId, liveKeys, deadline, now });
      if (outcome.ok !== true) legacyOk = false;
    }
    if (legacyOk && dirs.length > 0) {
      try {
        rmSync(marker, { force: true });
      } catch {
        // A marker we cannot remove is retried on the next start.
      }
    }
    return current;
  }

  return {
    boardSegmentOf,
    nativeSessionIdOf,
    sessionTelemetryOf,
    beginTurnTelemetry,
    sampleActiveTurnDuration,
    syncLiveTurnTelemetry,
    finishTurnTelemetry,
    drainBoardSessionSync,
    recordSkillEvidence,
    applyUsageEvent,
    prepareBoardTelemetry,
    registerBoardSession,
    annotateBoardSession,
    settleAnalytics,
    closeBoardSession,
    reconcileBoardSessions,
  };
}
