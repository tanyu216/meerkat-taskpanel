/**
 * B28 · Agents view state — role selection, 7d summary read, selected-role runs
 * read, and debounced SSE refresh (TP-0614).
 *
 * Design rules (`design/fidelity-agents-view.md` §8):
 *   * **One selection truth**: `agents.selectedRole` (mirrored to/from
 *     `?role=<name>` by `stores/route.js` and bound directly to
 *     `[data-agents-view][data-agents-role]`). No `localStorage`, no second ref.
 *   * **Zero client-side aggregation**: summary entries come verbatim from
 *     `GET /api/v1/tasks/sessions/summary?window=7d` (TP-0612).
 *   * **Zero new SSE event types**: subscribes to `onActivityStream` (the
 *     board's single EventSource) and debounces refreshes on existing
 *     `session_registered` / `session_closed` / `import_completed` events while
 *     the view is open; off-view events mark `stale` for the next open.
 */
import { reactive } from "vue";

import { SESSION_STATUS } from "../lib/board-enums.js";
import { invalidatesAgentsSummary } from "../lib/events.js";
import { agentsQuery, normalizeAgentsTab, readAgentsQuery, readAgentsRole } from "../lib/route.js";
import { api } from "../services/api.js";

import { onActivityStream } from "./board.js";
import { view } from "./ui.js";

const SUMMARY_WINDOW = "7d";
const RUNS_LIMIT = 50;
const SSE_DEBOUNCE_MS = 400;
const ALL_RUN_STATUSES = Object.freeze([
  SESSION_STATUS.RUNNING,
  SESSION_STATUS.CLOSED,
  SESSION_STATUS.FAILED,
]);

/** @type {{selectedRole: string|null, activeTab: "overview"|"routing", window: string, since: string|null, until: string|null, entries: object[], loading: boolean, loaded: boolean, stale: boolean, error: unknown, allRuns: object[], allRunsLoaded: boolean, allRunsLoading: boolean, allRunsError: unknown, runsByRole: Record<string, object[]>, runsLoaded: Record<string, boolean>, runsLoading: boolean, runsError: unknown}} */
export const agents = reactive({
  selectedRole: null,
  activeTab: "overview",
  window: SUMMARY_WINDOW,
  since: null,
  until: null,
  entries: [],
  loading: false,
  loaded: false,
  stale: false,
  error: null,
  allRuns: [],
  allRunsLoaded: false,
  allRunsLoading: false,
  allRunsError: null,
  runsByRole: {},
  runsLoaded: {},
  runsLoading: false,
  runsError: null,
});

let summaryToken = 0;
let runsToken = 0;
let allRunsToken = 0;
let refreshTimer = null;

/** Normalize a role parameter (`null` when empty/absent). */
function normalizeRole(role) {
  const text = typeof role === "string" ? role.trim() : "";
  return text === "" ? null : text;
}

/** Write the selected role in place (`null` clears to overview face). */
export function setSelectedRole(role) {
  agents.selectedRole = normalizeRole(role);
  return agents.selectedRole;
}

/** Write the active B28 sub-tab (`overview` | `routing`). */
export function setAgentsTab(tab) {
  agents.activeTab = normalizeAgentsTab(tab);
  return agents.activeTab;
}

/** Reader half for `stores/route.js#applyLocation` — parses `?role=` without writing history. */
export function applyAgentsRole(search) {
  return setSelectedRole(readAgentsRole(search));
}

/** Reader half for `stores/route.js#applyLocation` — parses `?role=` and `?tab=routing`. */
export function applyAgentsQuery(search) {
  const { role, tab } = readAgentsQuery(search);
  setSelectedRole(role);
  setAgentsTab(tab);
  return { role: agents.selectedRole, tab: agents.activeTab };
}

/**
 * In-view role/tab writer: mirrors `agents.selectedRole` and `agents.activeTab`
 * (`?role=<name>&tab=routing`) onto the address via `replaceState`.
 */
export function replaceAgentsQuery(location = globalThis.location, history = globalThis.history) {
  if (!location || typeof history?.replaceState !== "function") return null;
  const query = agentsQuery({ role: agents.selectedRole, tab: agents.activeTab });
  if ((location.search ?? "") === query) return query;
  history.replaceState(null, "", `${location.pathname ?? ""}${query}${location.hash ?? ""}`);
  return query;
}

/**
 * Fetch `GET /api/v1/tasks/sessions/summary?window=7d`.
 * Errors are captured into `agents.error` without throwing unhandled rejections.
 *
 * @param {{silent?: boolean}} [options]
 */
export async function loadAgentsSummary(options = {}) {
  const token = ++summaryToken;
  if (!options.silent) agents.loading = true;
  agents.error = null;
  try {
    const data = await api.sessionsSummary({ window: SUMMARY_WINDOW });
    if (token !== summaryToken) return agents.entries;
    agents.window = data?.window ?? SUMMARY_WINDOW;
    agents.since = typeof data?.since === "string" ? data.since : null;
    agents.until = typeof data?.until === "string" ? data.until : null;
    agents.entries = Array.isArray(data?.entries) ? data.entries : [];
    agents.loaded = true;
    agents.stale = false;
  } catch (err) {
    if (token === summaryToken) agents.error = err;
  } finally {
    if (token === summaryToken && !options.silent) agents.loading = false;
  }
  return agents.entries;
}

/**
 * Fetch `GET /api/v1/sessions?owner=<role>&limit=50` for the selected role.
 *
 * @param {string|null|undefined} role
 * @param {{silent?: boolean}} [options]
 */
export async function loadRoleRuns(role, options = {}) {
  const name = normalizeRole(role);
  if (name === null) return [];
  const token = ++runsToken;
  if (!options.silent) agents.runsLoading = true;
  agents.runsError = null;
  try {
    const data = await api.sessions({ owner: name, limit: RUNS_LIMIT });
    if (token !== runsToken) return agents.runsByRole[name] ?? [];
    agents.runsByRole[name] = Array.isArray(data?.sessions) ? data.sessions : [];
    agents.runsLoaded[name] = true;
  } catch (err) {
    if (token === runsToken) agents.runsError = err;
  } finally {
    if (token === runsToken && !options.silent) agents.runsLoading = false;
  }
  return agents.runsByRole[name] ?? [];
}

/**
 * Fetch board-wide recent runs across all agents (`running` / `closed` / `failed`),
 * satisfying the server's required-filter contract on `GET /api/v1/sessions`
 * without altering any API route or schema, and deduplicating by session id.
 *
 * @param {{silent?: boolean}} [options]
 */
export async function loadAllRuns(options = {}) {
  const token = ++allRunsToken;
  if (!options.silent) agents.allRunsLoading = true;
  agents.allRunsError = null;
  try {
    const responses = await Promise.all(
      ALL_RUN_STATUSES.map((status) => api.sessions({ status, limit: RUNS_LIMIT })),
    );
    if (token !== allRunsToken) return agents.allRuns;
    const seen = new Set();
    const merged = [];
    for (const data of responses) {
      for (const row of Array.isArray(data?.sessions) ? data.sessions : []) {
        const key = row?.id ?? row?.session_id;
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        merged.push(row);
      }
    }
    agents.allRuns = merged;
    agents.allRunsLoaded = true;
  } catch (err) {
    if (token === allRunsToken) agents.allRunsError = err;
  } finally {
    if (token === allRunsToken && !options.silent) agents.allRunsLoading = false;
  }
  return agents.allRuns;
}

/**
 * React to an incoming SSE activity frame:
 *   * non-session events are ignored;
 *   * off-view session events mark `stale` (zero background traffic);
 *   * on-view session events coalesce into one trailing debounced refresh.
 *
 * @param {object} activity
 * @param {{schedule?: (fn: () => void, ms: number) => unknown, cancel?: (timer: unknown) => void, delayMs?: number}} [options]
 */
export function handleAgentsActivity(activity, options = {}) {
  if (!invalidatesAgentsSummary(activity?.event)) return;
  if (view.value !== "agents") {
    agents.stale = true;
    return;
  }
  const schedule = options.schedule ?? ((fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer?.unref?.();
    return timer;
  });
  const cancel = options.cancel ?? ((timer) => clearTimeout(timer));
  const delayMs = options.delayMs ?? SSE_DEBOUNCE_MS;

  if (refreshTimer !== null) cancel(refreshTimer);
  refreshTimer = schedule(async () => {
    refreshTimer = null;
    if (view.value !== "agents") {
      agents.stale = true;
      return;
    }
    await loadAgentsSummary({ silent: true });
    if (agents.selectedRole !== null) {
      await loadRoleRuns(agents.selectedRole, { silent: true });
    } else {
      await loadAllRuns({ silent: true });
    }
  }, delayMs);
}

/* Subscribe once to the board's single live stream (zero second EventSource). */
onActivityStream((activity) => handleAgentsActivity(activity));

/** Reset store state (used by unit tests). */
export function resetAgentsStore() {
  summaryToken += 1;
  runsToken += 1;
  allRunsToken += 1;
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  agents.selectedRole = null;
  agents.activeTab = "overview";
  agents.window = SUMMARY_WINDOW;
  agents.since = null;
  agents.until = null;
  agents.entries = [];
  agents.loading = false;
  agents.loaded = false;
  agents.stale = false;
  agents.error = null;
  agents.allRuns = [];
  agents.allRunsLoaded = false;
  agents.allRunsLoading = false;
  agents.allRunsError = null;
  agents.runsByRole = {};
  agents.runsLoaded = {};
  agents.runsLoading = false;
  agents.runsError = null;
}
