/**
 * B28 · Agents view — pure roster, 5-metric strip and recent-runs projection (TP-0614).
 *
 * Consumes two existing server reads without re-implementing any aggregation
 * formula in the browser:
 *   * `GET /api/v1/tasks/sessions/summary?window=7d` (TP-0612) — per-role 7d
 *     turns, outcomes, p50/p90 duration, cost_usd, last_active_at, running_tasks;
 *   * `GET /api/v1/sessions?owner=<role>` — recent session rows for the
 *     selected role, reusing the drawer session segment's formatting helpers
 *     (`formatDuration`, `timeLadder`, `notReported` em dash).
 *
 * Presence stays derived from the board's own task state (`deriveAgentRoster`),
 * shared 1:1 between `Sidebar.vue` and `AgentsView.vue` (`fidelity-agents-view.md`
 * §9 O-1). Missing values stay `null` here so the template renders an em dash
 * with an explanatory `title` and never fabricates `0` (Redlines R3/R4).
 *
 * Pure: no Vue, no DOM, no I/O.
 */

import { displayActorOf, isAgentKind, platformForActor, platformOfKind } from "./actor-kind.js";
import { SESSION_STATUS, STATUS } from "./board-enums.js";
import { identifierText } from "./identifier.js";
import { formatDuration } from "./session-telemetry.js";
import { TIME_RUNGS_THREE, newestFirst, timeLadder } from "./time.js";

/** Platforms allowed to display reported USD cost (Redline R4). */
const COST_REPORTING_PLATFORM = "claude";

/**
 * Parse a finite non-negative number (number or numeric string), else `null`.
 * Never coerces missing/malformed values to `0`.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function parseNonNegativeNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Format a finite non-negative USD cost as `$X.XX`, or `null` when missing.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function formatUsd(value) {
  const num = parseNonNegativeNumber(value);
  return num === null ? null : `$${num.toFixed(2)}`;
}

/**
 * Derive the agent roster shared by `Sidebar.vue` and `AgentsView.vue`.
 *
 * Presence is board-derived: an agent is `"running"` while it holds a card in
 * `in_progress` or `in_review`, `"idle"` otherwise. Rows stay grouped by
 * platform in first-appearance order (stable sort preserves actor roster order
 * inside each platform).
 *
 * @param {{assignees?: object[], tasks?: object[], activeTasks?: object[], activeLoaded?: boolean}} state
 * @returns {Array<{name: string, platform: string, presence: "running"|"idle", activeTask: {identifier: string, title: string}|null}>}
 */
export function deriveAgentRoster(state = {}) {
  const reading = state.activeLoaded ? (state.activeTasks ?? []) : (state.tasks ?? []);
  /** @type {Map<string, {identifier: string, title: string, platform: string|null, claimed: boolean}>} */
  const busyByName = new Map();
  for (const task of reading) {
    if (task?.status !== STATUS.IN_PROGRESS && task?.status !== STATUS.IN_REVIEW) continue;
    const display = displayActorOf(task);
    const name = display.name;
    if (name === "") continue;
    const taskPlatform = platformForActor(name, display.kind);
    const existing = busyByName.get(name);
    if (
      !existing ||
      (existing.platform === null && taskPlatform !== null) ||
      (!existing.claimed && display.claimed && taskPlatform !== null)
    ) {
      busyByName.set(name, {
        identifier: typeof task.identifier === "string" ? task.identifier : "",
        title: typeof task.title === "string" ? task.title : "",
        platform: taskPlatform,
        claimed: display.claimed,
      });
    }
  }

  const rows = [];
  const platformRank = new Map();
  for (const entry of state.assignees ?? []) {
    if (!isAgentKind(entry?.kind)) continue;
    const name = entry.display_name;
    if (typeof name !== "string" || name === "") continue;
    const active = busyByName.get(name) ?? null;
    const platform = active?.platform ?? platformForActor(name, entry.kind) ?? "claude";
    if (!platformRank.has(platform)) platformRank.set(platform, platformRank.size);
    const activeTask = active !== null ? { identifier: active.identifier, title: active.title } : null;
    rows.push({
      name,
      platform,
      presence: activeTask !== null ? SESSION_STATUS.RUNNING : "idle",
      activeTask,
    });
  }
  return rows.sort((a, b) => platformRank.get(a.platform) - platformRank.get(b.platform));
}

/**
 * Match one roster row `(name, platform)` to a P2 summary entry without
 * re-aggregating across entries.
 *
 * Prefers exact `(role_lower, owner_kind)`. If none matches, falls back to a
 * unique case-insensitive `role` entry (covering actor rows written with the
 * generic `agent` kind whose sessions recorded a concrete `owner_kind`). If a
 * role has entries across multiple platforms and none matches `platform`,
 * returns `null` rather than guessing or merging percentiles client-side.
 *
 * @param {string} name
 * @param {string} platform
 * @param {object[]} entries
 * @returns {object|null}
 */
export function matchSummaryEntry(name, platform, entries) {
  if (typeof name !== "string" || name === "" || !Array.isArray(entries)) return null;
  const target = name.trim().toLowerCase();
  const byRole = entries.filter(
    (entry) => typeof entry?.role === "string" && entry.role.trim().toLowerCase() === target,
  );
  if (byRole.length === 0) return null;
  const exact = byRole.find((entry) => entry.owner_kind === platform);
  if (exact) return exact;
  return byRole.length === 1 ? byRole[0] : null;
}

/**
 * Format the duration p50/p90 cell from the P2 summary entry.
 *
 * @param {object|null} durationMs
 * @returns {string|null}
 */
function formatSummaryDuration(durationMs) {
  const p50 = formatDuration(durationMs?.p50);
  const p90 = formatDuration(durationMs?.p90);
  if (p50 === null && p90 === null) return null;
  if (p50 !== null && p90 !== null) return `p50 ${p50} · p90 ${p90}`;
  return p50 !== null ? `p50 ${p50}` : `p90 ${p90}`;
}

/**
 * Build the view model for B28.1's roster rows, combining the board-derived
 * roster with P2's 7d summary entries.
 *
 * @param {ReturnType<typeof deriveAgentRoster>} roster
 * @param {object[]} summaryEntries
 * @param {{now?: number}} [options]
 */
export function buildRosterRows(roster, summaryEntries, options = {}) {
  const now = options.now ?? Date.now();
  return (roster ?? []).map((agent) => {
    const entry = matchSummaryEntry(agent.name, agent.platform, summaryEntries);
    const turns = Number.isInteger(entry?.turns) && entry.turns > 0 ? entry.turns : null;
    const hasWindowData = turns !== null;
    const emptyReason = "agents.runs.empty";
    const notReportedReason = "drawer.session.notReported";

    // Current running card pill: prefer P2's `running_tasks[0]`, fall back to
    // the board's active task so presence and pill stay consistent even before
    // summary lands.
    const runningTask = entry?.running_tasks?.[0] ?? null;
    const rawNowId =
      (typeof runningTask?.identifier === "string" && runningTask.identifier !== ""
        ? runningTask.identifier
        : agent.activeTask?.identifier) || null;
    const nowIdentifier = rawNowId ? identifierText(rawNowId) : null;
    const nowTitle = rawNowId ?? "";

    const completed = Number.isInteger(entry?.outcomes?.completed) ? entry.outcomes.completed : 0;
    const failed = Number.isInteger(entry?.outcomes?.failed) ? entry.outcomes.failed : 0;
    const interrupted = Number.isInteger(entry?.outcomes?.interrupted) ? entry.outcomes.interrupted : 0;
    const outcomeValue = hasWindowData ? `${completed} ✓ · ${failed} ✗` : null;
    const outcomeTitle =
      hasWindowData && interrupted > 0
        ? `${completed} ✓ · ${failed} ✗ · ${interrupted} interrupted`
        : outcomeValue ?? "";

    const durationValue = hasWindowData ? formatSummaryDuration(entry?.duration_ms) : null;

    // Redline R4: cost is claude-only; non-claude or missing stays null (never 0).
    // Trust the matched summary entry's own `owner_kind` when present so a role
    // whose 7d summary came from claude still reports its claude cost while
    // actively running a card on another platform.
    const isClaude = (entry?.owner_kind ?? agent.platform) === COST_REPORTING_PLATFORM;
    const costValue = hasWindowData && isClaude ? formatUsd(entry?.cost_usd) : null;
    const costMissingKey = hasWindowData ? notReportedReason : emptyReason;

    const lastActiveIso = typeof entry?.last_active_at === "string" && entry.last_active_at !== "" ? entry.last_active_at : null;
    const lastActiveTime = lastActiveIso ? timeLadder(lastActiveIso, now, TIME_RUNGS_THREE) : null;

    return {
      name: agent.name,
      platform: agent.platform,
      presence: agent.presence,
      nowIdentifier,
      nowTitle,
      metrics: {
        turns: {
          value: hasWindowData ? String(turns) : null,
          title: hasWindowData ? String(turns) : "",
          missingKey: emptyReason,
        },
        outcome: {
          value: outcomeValue,
          title: outcomeTitle,
          missingKey: emptyReason,
        },
        duration: {
          value: durationValue,
          title: durationValue ?? "",
          missingKey: hasWindowData ? notReportedReason : emptyReason,
        },
        cost: {
          value: costValue,
          title: costValue ?? "",
          missingKey: costMissingKey,
        },
        lastActive: {
          value: lastActiveTime ? lastActiveIso : null,
          iso: lastActiveIso,
          time: lastActiveTime,
          missingKey: emptyReason,
        },
      },
    };
  });
}

/**
 * Project one wire session row onto `data-run-outcome`'s closed 3-value domain
 * (`running | completed | failed`, `fidelity-agents-view.md` §1 & §2.4).
 *
 * @param {object} session
 * @returns {"running"|"completed"|"failed"}
 */
function runOutcomeOf(session) {
  if (session?.status === SESSION_STATUS.RUNNING) return SESSION_STATUS.RUNNING;
  if (session?.status === SESSION_STATUS.FAILED) return SESSION_STATUS.FAILED;
  if (session?.meta?.outcome === SESSION_STATUS.FAILED) return SESSION_STATUS.FAILED;
  return "completed";
}

/**
 * Project recent session rows for the selected role (B28.2), filtered to the
 * 7d summary window (`since`, when available; running rows are always kept) and
 * ordered newest-first.
 *
 * @param {object[]} sessions wire session rows from `GET /api/v1/sessions`
 * @param {{since?: string|null, now?: number, limit?: number, tasksById?: Map<string, {identifier?: string, title?: string}>}} [options]
 */
export function buildRunRows(sessions, options = {}) {
  const now = options.now ?? Date.now();
  const sinceMs = typeof options.since === "string" && options.since !== "" ? Date.parse(options.since) : NaN;
  const hasSince = Number.isFinite(sinceMs);
  const cap = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : null;

  const inWindow = (sessions ?? []).filter((session) => {
    if (!session || typeof session !== "object") return false;
    if (session.status === SESSION_STATUS.RUNNING) return true;
    if (!hasSince) return true;
    const tsMs = Date.parse(session.ts ?? "");
    return Number.isFinite(tsMs) && tsMs >= sinceMs;
  });

  const running = newestFirst(
    inWindow.filter((session) => session.status === SESSION_STATUS.RUNNING),
    "ts",
  );
  const settled = newestFirst(
    inWindow.filter((session) => session.status !== SESSION_STATUS.RUNNING),
    "ts",
  );

  const ordered = cap !== null ? [...running, ...settled].slice(0, cap) : [...running, ...settled];

  return ordered.map((session) => {
    const owner =
      typeof session.owner === "string" && session.owner !== ""
        ? session.owner
        : typeof session.meta?.role === "string"
          ? session.meta.role
          : "";
    const platform =
      platformOfKind(session.owner_kind) ??
      platformForActor(owner, session.owner_kind) ??
      "claude";
    const outcome = runOutcomeOf(session);
    const metaDuration = parseNonNegativeNumber(session.meta?.duration_ms);
    const telemetryActive = parseNonNegativeNumber(session.telemetry?.duration?.active_ms);
    const durationMs = metaDuration ?? telemetryActive;
    const formattedDuration = formatDuration(durationMs);
    const durationText =
      formattedDuration === null
        ? null
        : outcome === SESSION_STATUS.RUNNING
          ? `active ${formattedDuration}`
          : formattedDuration;

    // Redline R4: cost is claude-only; non-claude always null (em dash).
    const rawCost =
      platform === COST_REPORTING_PLATFORM
        ? parseNonNegativeNumber(session.meta?.cost_usd) ?? parseNonNegativeNumber(session.telemetry?.cost_usd)
        : null;
    const costText = formatUsd(rawCost);

    const startedIso =
      (typeof session.telemetry?.duration?.started_at === "string" && session.telemetry.duration.started_at !== ""
        ? session.telemetry.duration.started_at
        : typeof session.ts === "string" && session.ts !== ""
          ? session.ts
          : null);
    const started = startedIso ? timeLadder(startedIso, now, TIME_RUNGS_THREE) : null;

    const fallbackTask =
      options.tasksById instanceof Map && typeof session.task_id === "string"
        ? options.tasksById.get(session.task_id)
        : null;
    const rawTaskIdentifier =
      typeof session.task_identifier === "string" && session.task_identifier !== ""
        ? session.task_identifier
        : typeof fallbackTask?.identifier === "string" && fallbackTask.identifier !== ""
          ? fallbackTask.identifier
          : null;
    const taskTitle =
      typeof session.task_title === "string" && session.task_title !== ""
        ? session.task_title
        : typeof fallbackTask?.title === "string"
          ? fallbackTask.title
          : "";

    return {
      id: session.id ?? session.session_id,
      sessionId: session.session_id ?? session.id ?? "",
      taskId: typeof session.task_id === "string" && session.task_id !== "" ? session.task_id : null,
      taskIdentifier: rawTaskIdentifier,
      taskDisplay: rawTaskIdentifier ? identifierText(rawTaskIdentifier) : null,
      taskTitle,
      owner,
      platform,
      outcome,
      durationText,
      durationTitle: durationText ?? "",
      costText,
      startedIso,
      started,
    };
  });
}

/**
 * Format an ISO window boundary pair (`since`, `until`) as `MM-DD → MM-DD`.
 *
 * @param {string|null|undefined} since
 * @param {string|null|undefined} until
 * @returns {string|null}
 */
function formatWindowRange(since, until) {
  const s = /^(\d{4})-(\d{2}-\d{2})/.exec(String(since ?? ""));
  const u = /^(\d{4})-(\d{2}-\d{2})/.exec(String(until ?? ""));
  if (!s || !u) return null;
  return `${s[2]} → ${u[2]}`;
}

/**
 * Project the 4-card 7d Fleet Pulse strip at the top of B28 (`AgentsView.vue`).
 *
 * Pure additive accounting over existing reads (`deriveAgentRoster`, P2's 7d
 * summary entries, and `board.inboxTasks`):
 *   * Missing 7d window data stays `null` (never `0` — Redline R3);
 *   * Cost sums only reported `claude` entries (never non-claude — Redline R4).
 *
 * @param {ReturnType<typeof deriveAgentRoster>} roster
 * @param {object[]} summaryEntries
 * @param {object[]} inboxTasks
 * @param {{window?: string, since?: string|null, until?: string|null}} [meta]
 */
export function buildAgentsPulse(roster, summaryEntries, inboxTasks = [], meta = {}) {
  const roles = Array.isArray(roster) ? roster : [];
  const entries = Array.isArray(summaryEntries) ? summaryEntries : [];
  const tasks = Array.isArray(inboxTasks) ? inboxTasks : [];

  const totalRoles = roles.length;
  const runningRoles = roles.filter((r) => r?.presence === SESSION_STATUS.RUNNING).length;
  const platformMap = new Map();
  for (const r of roles) {
    const p = r?.platform ?? "claude";
    const slot = platformMap.get(p) ?? { platform: p, count: 0, running: 0 };
    slot.count += 1;
    if (r?.presence === SESSION_STATUS.RUNNING) slot.running += 1;
    platformMap.set(p, slot);
  }

  let sumTurns = 0;
  let completed = 0;
  let failed = 0;
  let interrupted = 0;
  let claudeCostSum = 0;
  let claudeRolesReporting = 0;

  for (const entry of entries) {
    if (Number.isInteger(entry?.turns) && entry.turns > 0) sumTurns += entry.turns;
    if (Number.isInteger(entry?.outcomes?.completed) && entry.outcomes.completed > 0) {
      completed += entry.outcomes.completed;
    }
    if (Number.isInteger(entry?.outcomes?.failed) && entry.outcomes.failed > 0) {
      failed += entry.outcomes.failed;
    }
    if (Number.isInteger(entry?.outcomes?.interrupted) && entry.outcomes.interrupted > 0) {
      interrupted += entry.outcomes.interrupted;
    }
    if (entry?.owner_kind === COST_REPORTING_PLATFORM) {
      const c = parseNonNegativeNumber(entry?.cost_usd);
      if (c !== null) {
        claudeCostSum += c;
        claudeRolesReporting += 1;
      }
    }
  }

  const hasTurns = sumTurns > 0;
  const settled = completed + failed;
  const outcomeAll = completed + failed + interrupted;
  const successRatePct = hasTurns && settled > 0 ? Math.round((completed / settled) * 100) : null;

  let inProgress = 0;
  let inReview = 0;
  let waiting = 0;
  let queued = 0;
  let liveSessions = 0;
  for (const task of tasks) {
    if (!displayActorOf(task).isAgent) continue;
    if (task?.live_session === true) liveSessions += 1;
    if (task?.status === STATUS.IN_PROGRESS) inProgress += 1;
    else if (task?.status === STATUS.IN_REVIEW) inReview += 1;
    else if (task?.status === STATUS.AWAITING || task?.status === STATUS.BLOCKED) waiting += 1;
    else if (task?.status === STATUS.TODO || task?.status === STATUS.BACKLOG) queued += 1;
  }

  return {
    roles: {
      total: totalRoles,
      running: runningRoles,
      idle: Math.max(0, totalRoles - runningRoles),
      platforms: [...platformMap.values()],
    },
    turns: {
      total: hasTurns ? sumTurns : null,
      completed,
      failed,
      interrupted,
      successRatePct,
      bar: {
        completedPct: outcomeAll > 0 ? Math.round((completed / outcomeAll) * 100) : 0,
        failedPct: outcomeAll > 0 ? Math.round((failed / outcomeAll) * 100) : 0,
        interruptedPct: outcomeAll > 0 ? Math.max(0, 100 - Math.round((completed / outcomeAll) * 100) - Math.round((failed / outcomeAll) * 100)) : 0,
      },
    },
    workload: {
      total: inProgress + inReview + waiting + queued,
      inProgress,
      inReview,
      waiting,
      queued,
      liveSessions,
    },
    cost: {
      value: claudeRolesReporting > 0 ? formatUsd(claudeCostSum) : null,
      claudeRolesReporting,
      window: meta?.window ?? "7d",
      rangeText: formatWindowRange(meta?.since, meta?.until),
    },
  };
}
