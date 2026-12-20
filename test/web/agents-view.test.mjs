/**
 * B28 · Agents view — pure derivation and store behaviour (TP-0614).
 *
 * Browser-free unit tests covering:
 *   1. Shared roster derivation (1:1 mirror between Sidebar and Agents view;
 *      presence derived from board tasks).
 *   2. 5-metric strip projection from P2 `GET /api/v1/tasks/sessions/summary?window=7d`
 *      without re-implementing any aggregation formula (missing data → null /
 *      em-dash, never 0; cost claude-only).
 *   3. Recent runs row projection from `GET /api/v1/sessions?owner=<role>`
 *      (7d window filter keeping running rows, outcome mapping, duration/cost
 *      formatting, non-claude cost always null).
 *   4. Agents store lifecycle: open-view fetch, role selection + URL replace,
 *      SSE debounced refresh (view-gated, burst-coalescing, zero unhandled errors).
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, describe, it } from "node:test";

import {
  buildAgentsPulse,
  buildRosterRows,
  buildRunRows,
  deriveAgentRoster,
  formatUsd,
  matchSummaryEntry,
} from "../../web/src/lib/agents-view.js";

register("./support/vue-loader.mjs", import.meta.url);

const NOW = Date.parse("2026-12-08T04:00:00Z");

describe("web/agents-view — shared roster & presence derivation", () => {
  it("mirrors sidebar grouping (platform first-appearance order) and derives presence from board tasks", () => {
    const assignees = [
      { display_name: "Terry", kind: "human" },
      { display_name: "jobs", kind: "claude" },
      { display_name: "elon", kind: "openclaw" },
      { display_name: "linus", kind: "claude" },
      { display_name: "turing", kind: "codex" },
    ];
    const tasks = [
      { identifier: "TD-125", title: "Spec", status: "in_progress", assignee: { display_name: "jobs", kind: "claude" } },
      { identifier: "TD-124", title: "Review", status: "in_review", assignee: { display_name: "elon", kind: "openclaw" } },
      { identifier: "TD-126", title: "Done", status: "done", assignee: { display_name: "linus", kind: "claude" } },
    ];
    const roster = deriveAgentRoster({ assignees, tasks, activeTasks: tasks, activeLoaded: true });
    assert.deepEqual(
      roster.map((r) => [r.name, r.platform, r.presence, r.activeTask?.identifier ?? null]),
      [
        ["jobs", "claude", "running", "TD-125"],
        ["linus", "claude", "idle", null],
        ["elon", "openclaw", "running", "TD-124"],
        ["turing", "codex", "idle", null],
      ],
    );
  });
});

describe("web/agents-view — 5-metric strip projection (P2 contract)", () => {
  it("formats claude metrics verbatim and keeps missing data null (never 0)", () => {
    const roster = [
      { name: "jobs", platform: "claude", presence: "running", activeTask: { identifier: "TD-125", title: "Work" } },
      { name: "linus", platform: "claude", presence: "idle", activeTask: null },
      { name: "elon", platform: "openclaw", presence: "running", activeTask: null },
    ];
    const entries = [
      {
        role: "jobs",
        owner_kind: "claude",
        turns: 42,
        outcomes: { completed: 39, failed: 3, interrupted: 0 },
        duration_ms: { p50: 240_000, p90: 1_080_000 },
        cost_usd: 2.87,
        last_active_at: "2026-12-08T03:48:00Z",
        running_tasks: [{ task_id: "t1", identifier: "TD-125", title: "Work", session_id: "s1", seg: "worker", ts: "2026-12-08T03:48:00Z" }],
      },
      {
        role: "elon",
        owner_kind: "openclaw",
        turns: 15,
        outcomes: { completed: 14, failed: 1, interrupted: 0 },
        duration_ms: { p50: 300_000, p90: 1_440_000 },
        cost_usd: null,
        last_active_at: "2026-12-08T03:42:00Z",
        running_tasks: [{ task_id: "t2", identifier: "TD-124", title: "Fix", session_id: "s2", seg: "worker", ts: "2026-12-08T03:42:00Z" }],
      },
    ];

    const rows = buildRosterRows(roster, entries, { now: NOW });
    assert.equal(rows.length, 3);

    // jobs (claude): all 5 metrics populated
    assert.equal(rows[0].nowIdentifier, "TD-125");
    assert.equal(rows[0].metrics.turns.value, "42");
    assert.equal(rows[0].metrics.outcome.value, "39 ✓ · 3 ✗");
    assert.equal(rows[0].metrics.duration.value, "p50 4m · p90 18m");
    assert.equal(rows[0].metrics.cost.value, "$2.87");
    assert.equal(rows[0].metrics.lastActive.time.key, "time.minutesAgo");
    assert.equal(rows[0].metrics.lastActive.time.arg, 12);

    // linus (zero runs): all 5 metrics missing → em-dash with empty-window reason
    for (const key of ["turns", "outcome", "duration", "cost", "lastActive"]) {
      assert.equal(rows[1].metrics[key].value, null, `linus.${key} must be null, never 0`);
      assert.equal(rows[1].metrics[key].missingKey, "agents.runs.empty");
    }

    // elon (openclaw): cost stays null with notReported reason; running_tasks supplies nowIdentifier
    assert.equal(rows[2].nowIdentifier, "TD-124");
    assert.equal(rows[2].metrics.turns.value, "15");
    assert.equal(rows[2].metrics.cost.value, null);
    assert.equal(rows[2].metrics.cost.missingKey, "drawer.session.notReported");
  });

  it("never shows cost on non-claude platforms even if cost_usd is numeric", () => {
    const roster = [{ name: "turing", platform: "codex", presence: "idle", activeTask: null }];
    const entries = [
      {
        role: "turing",
        owner_kind: "codex",
        turns: 4,
        outcomes: { completed: 4, failed: 0, interrupted: 0 },
        duration_ms: { p50: 420_000, p90: 720_000 },
        cost_usd: 1.23,
        last_active_at: "2026-12-07T04:00:00Z",
        running_tasks: [],
      },
    ];
    const [row] = buildRosterRows(roster, entries, { now: NOW });
    assert.equal(row.metrics.cost.value, null);
    assert.equal(row.metrics.cost.missingKey, "drawer.session.notReported");
    assert.equal(formatUsd(null), null);
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(2.874), "$2.87");
  });

  it("still shows claude summary cost when the role's active claim is on another platform", () => {
    const roster = [{ name: "jobs", platform: "antigravity", presence: "running", activeTask: { identifier: "TD-5", title: "Work" } }];
    const entries = [
      {
        role: "jobs",
        owner_kind: "claude",
        turns: 42,
        outcomes: { completed: 39, failed: 3, interrupted: 0 },
        duration_ms: { p50: 240_000, p90: 1_080_000 },
        cost_usd: 2.87,
        last_active_at: "2026-12-08T03:48:00Z",
        running_tasks: [],
      },
    ];
    const [row] = buildRosterRows(roster, entries, { now: NOW });
    assert.equal(row.metrics.cost.value, "$2.87");
  });

  it("matches summary entries case-insensitively with exact platform preferred", () => {
    const entries = [
      { role: "Linus", owner_kind: "antigravity", turns: 3 },
      { role: "Linus", owner_kind: "claude", turns: 9 },
    ];
    assert.equal(matchSummaryEntry("linus", "claude", entries)?.turns, 9);
    assert.equal(matchSummaryEntry("linus", "antigravity", entries)?.turns, 3);
    assert.equal(matchSummaryEntry("linus", "codex", entries), null, "ambiguous multi-platform role does not guess");
    assert.equal(matchSummaryEntry("jobs", "claude", [{ role: "Jobs", owner_kind: "codex", turns: 2 }])?.turns, 2);
  });
});

describe("web/agents-view — recent runs projection", () => {
  it("filters to 7d window (keeping running rows), maps outcomes, and hides non-claude cost", () => {
    const since = "2026-12-01T04:00:00Z";
    const sessions = [
      {
        id: "s1",
        task_id: "t1",
        task_identifier: "QS-0272",
        task_title: "Implement MAC strategy",
        owner: "jobs",
        owner_kind: "claude",
        session_id: "31375beb-5dba-5cf2-9669-a2779e2de4cf",
        status: "running",
        ts: "2026-11-20T00:00:00Z", // old ts, but still running → kept
        meta: {},
        telemetry: { cost_usd: 0.41, duration: { active_ms: 720_000, started_at: "2026-12-08T03:48:00Z" } },
      },
      {
        id: "s2",
        task_id: "t2",
        owner: "jobs",
        owner_kind: "claude",
        session_id: "sess_claude_02",
        status: "closed",
        ts: "2026-12-08T01:00:00Z",
        meta: { outcome: "completed", duration_ms: 1_080_000, cost_usd: "0.86" },
        telemetry: null,
      },
      {
        id: "s3",
        owner: "jobs",
        owner_kind: "openclaw",
        session_id: "sess_openclaw_03",
        status: "failed",
        ts: "2026-12-07T04:00:00Z",
        meta: { outcome: "failed", duration_ms: 540_000, cost_usd: 0.99 },
        telemetry: null,
      },
      {
        id: "s4",
        owner: "jobs",
        owner_kind: "claude",
        session_id: "sess_claude_old",
        status: "closed",
        ts: "2026-11-01T00:00:00Z", // outside 7d window → excluded
        meta: { outcome: "completed", duration_ms: 60_000, cost_usd: 0.1 },
        telemetry: null,
      },
    ];

    const tasksById = new Map([["t2", { identifier: "TP-0742", title: "Register session-state" }]]);
    const runs = buildRunRows(sessions, { since, now: NOW, tasksById });
    assert.deepEqual(runs.map((r) => r.id), ["s1", "s2", "s3"]);

    assert.equal(runs[0].outcome, "running");
    assert.equal(runs[0].owner, "jobs");
    assert.equal(runs[0].taskIdentifier, "QS-0272");
    assert.equal(runs[0].taskDisplay, "QS-0272");
    assert.equal(runs[0].taskTitle, "Implement MAC strategy");
    assert.equal(runs[0].durationText, "active 12m");
    assert.equal(runs[0].costText, "$0.41");
    assert.equal(runs[0].started.key, "time.minutesAgo");

    assert.equal(runs[1].outcome, "completed");
    assert.equal(runs[1].owner, "jobs");
    assert.equal(runs[1].taskIdentifier, "TP-0742");
    assert.equal(runs[1].taskTitle, "Register session-state");
    assert.equal(runs[1].durationText, "18m");
    assert.equal(runs[1].costText, "$0.86");

    assert.equal(runs[2].outcome, "failed");
    assert.equal(runs[2].owner, "jobs");
    assert.equal(runs[2].taskIdentifier, null);
    assert.equal(runs[2].durationText, "9m");
    assert.equal(runs[2].costText, null, "non-claude run cost must stay null");
  });
});

describe("web/stores/agents — fetch & SSE debounced refresh", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("fetches summary and selected role runs, debounces SSE bursts, and ignores off-view events", async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(url);
      if (url.includes("/tasks/sessions/summary")) {
        return {
          status: 200,
          json: async () => ({
            ok: true,
            data: { window: "7d", since: "2026-12-01T00:00:00Z", until: "2026-12-08T00:00:00Z", entries: [] },
          }),
        };
      }
      if (url.includes("/sessions")) {
        return { status: 200, json: async () => ({ ok: true, data: { sessions: [] } }) };
      }
      return { status: 200, json: async () => ({ ok: true, data: {} }) };
    };

    const ui = await import("../../web/src/stores/ui.js");
    const store = await import("../../web/src/stores/agents.js");

    store.resetAgentsStore();
    ui.mirrorView("board");

    // Off-view SSE event: marks stale, issues 0 network requests
    let scheduled = [];
    store.handleAgentsActivity(
      { event: "session_closed" },
      { schedule: (fn) => { scheduled.push(fn); return scheduled.length; }, cancel: () => {} },
    );
    assert.equal(scheduled.length, 0);
    assert.equal(calls.length, 0);
    assert.equal(store.agents.stale, true);

    // Entering agents view fetches summary + runs for selected role
    ui.mirrorView("agents");
    store.setSelectedRole("jobs");
    await store.loadAgentsSummary();
    await store.loadRoleRuns("jobs");
    assert.deepEqual(calls, [
      "/api/v1/tasks/sessions/summary?window=7d",
      "/api/v1/sessions?owner=jobs&limit=50",
    ]);

    // Burst of 3 SSE session events while on agents view coalesces into 1 debounced refresh
    calls.length = 0;
    let pendingFn = null;
    let canceled = 0;
    const timerOpts = {
      schedule: (fn) => {
        pendingFn = fn;
        return Symbol("t");
      },
      cancel: () => {
        canceled += 1;
      },
    };
    store.handleAgentsActivity({ event: "session_registered" }, timerOpts);
    store.handleAgentsActivity({ event: "session_closed" }, timerOpts);
    store.handleAgentsActivity({ event: "session_closed" }, timerOpts);
    assert.equal(canceled, 2, "burst events cancel prior debounce timers");
    assert.equal(calls.length, 0, "no eager fetch before debounce fires");
    await pendingFn();
    assert.deepEqual(calls, [
      "/api/v1/tasks/sessions/summary?window=7d",
      "/api/v1/sessions?owner=jobs&limit=50",
    ]);

    // Non-session event does not schedule refresh
    calls.length = 0;
    pendingFn = null;
    store.handleAgentsActivity({ event: "comment_added" }, timerOpts);
    assert.equal(pendingFn, null);
    assert.equal(calls.length, 0);
  });

  it("fetches and deduplicates board-wide runs across all statuses when no role is selected", async () => {
    const calls = [];
    const byStatus = {
      running: [{ id: "r1", owner: "jobs", owner_kind: "claude", session_id: "sess_1", status: "running", ts: "2026-12-08T03:50:00Z" }],
      closed: [
        { id: "r2", owner: "elon", owner_kind: "openclaw", session_id: "sess_2", status: "closed", ts: "2026-12-08T03:00:00Z" },
        { id: "r1", owner: "jobs", owner_kind: "claude", session_id: "sess_1", status: "running", ts: "2026-12-08T03:50:00Z" },
      ],
      failed: [{ id: "r3", owner: "turing", owner_kind: "codex", session_id: "sess_3", status: "failed", ts: "2026-12-08T02:00:00Z" }],
    };
    globalThis.fetch = async (url) => {
      calls.push(url);
      if (url.includes("/tasks/sessions/summary")) {
        return {
          status: 200,
          json: async () => ({
            ok: true,
            data: { window: "7d", since: "2026-12-01T00:00:00Z", until: "2026-12-08T00:00:00Z", entries: [] },
          }),
        };
      }
      const m = /status=([a-z]+)/.exec(url);
      const list = m ? (byStatus[m[1]] ?? []) : [];
      return { status: 200, json: async () => ({ ok: true, data: { sessions: list } }) };
    };

    const ui = await import("../../web/src/stores/ui.js");
    const store = await import("../../web/src/stores/agents.js");

    store.resetAgentsStore();
    ui.mirrorView("agents");
    store.setSelectedRole(null);

    const rows = await store.loadAllRuns();
    assert.deepEqual(rows.map((r) => r.id), ["r1", "r2", "r3"]);
    assert.equal(store.agents.allRunsLoaded, true);
    assert.deepEqual(calls, [
      "/api/v1/sessions?status=running&limit=50",
      "/api/v1/sessions?status=closed&limit=50",
      "/api/v1/sessions?status=failed&limit=50",
    ]);

    // SSE refresh while unselected refreshes summary + allRuns
    calls.length = 0;
    let pendingFn = null;
    store.handleAgentsActivity(
      { event: "session_closed" },
      { schedule: (fn) => { pendingFn = fn; return 1; }, cancel: () => {} },
    );
    await pendingFn();
    assert.deepEqual(calls, [
      "/api/v1/tasks/sessions/summary?window=7d",
      "/api/v1/sessions?status=running&limit=50",
      "/api/v1/sessions?status=closed&limit=50",
      "/api/v1/sessions?status=failed&limit=50",
    ]);
  });
});

describe("web/agents-view — 7d fleet pulse strip projection", () => {
  it("aggregates active roles, 7d turns/outcomes completion rate, agent workload, and claude-only cost", () => {
    const roster = [
      { name: "jobs", platform: "claude", presence: "running", activeTask: { identifier: "TD-125", title: "Spec" } },
      { name: "linus", platform: "claude", presence: "idle", activeTask: null },
      { name: "elon", platform: "openclaw", presence: "running", activeTask: { identifier: "TD-124", title: "Review" } },
      { name: "turing", platform: "codex", presence: "idle", activeTask: null },
    ];
    const entries = [
      {
        role: "jobs",
        owner_kind: "claude",
        turns: 40,
        outcomes: { completed: 36, failed: 4, interrupted: 2 },
        cost_usd: 2.5,
      },
      {
        role: "elon",
        owner_kind: "openclaw",
        turns: 10,
        outcomes: { completed: 9, failed: 1, interrupted: 0 },
        cost_usd: 9.99, // non-claude cost must never enter reported cost total (R4)
      },
    ];
    const inboxTasks = [
      { id: "1", status: "in_progress", live_session: true, assignee: { display_name: "jobs", kind: "claude" } },
      { id: "2", status: "in_review", live_session: false, assignee: { display_name: "elon", kind: "openclaw" } },
      { id: "3", status: "awaiting", live_session: false, assignee: { display_name: "jobs", kind: "claude" } },
      { id: "4", status: "blocked", live_session: false, assignee: { display_name: "linus", kind: "claude" } },
      { id: "5", status: "todo", live_session: false, assignee: { display_name: "turing", kind: "codex" } },
      { id: "6", status: "backlog", live_session: false, assignee: { display_name: "turing", kind: "codex" } },
      { id: "7", status: "in_progress", live_session: false, assignee: { display_name: "Terry", kind: "human" } },
    ];

    const pulse = buildAgentsPulse(roster, entries, inboxTasks, {
      window: "7d",
      since: "2026-12-01T04:00:00Z",
      until: "2026-12-08T04:00:00Z",
    });

    assert.equal(pulse.roles.total, 4);
    assert.equal(pulse.roles.running, 2);
    assert.equal(pulse.roles.idle, 2);
    assert.deepEqual(
      pulse.roles.platforms.map((p) => [p.platform, p.count, p.running]),
      [
        ["claude", 2, 1],
        ["openclaw", 1, 1],
        ["codex", 1, 0],
      ],
    );

    assert.equal(pulse.turns.total, 50);
    assert.equal(pulse.turns.completed, 45);
    assert.equal(pulse.turns.failed, 5);
    assert.equal(pulse.turns.interrupted, 2);
    assert.equal(pulse.turns.successRatePct, 90);
    assert.ok(pulse.turns.bar.completedPct > 80);

    // Human-assigned task #7 is excluded from agent workload
    assert.deepEqual(pulse.workload, {
      total: 6,
      inProgress: 1,
      inReview: 1,
      waiting: 2,
      queued: 2,
      liveSessions: 1,
    });

    // Only claude cost ($2.50) counts
    assert.equal(pulse.cost.value, "$2.50");
    assert.equal(pulse.cost.claudeRolesReporting, 1);
    assert.equal(pulse.cost.window, "7d");
    assert.equal(pulse.cost.rangeText, "12-01 → 12-08");
  });

  it("keeps turns and cost null (never 0) when the 7d window has zero runs", () => {
    const roster = [{ name: "linus", platform: "claude", presence: "idle", activeTask: null }];
    const pulse = buildAgentsPulse(roster, [], [], { window: "7d", since: null, until: null });
    assert.equal(pulse.turns.total, null);
    assert.equal(pulse.turns.successRatePct, null);
    assert.equal(pulse.cost.value, null);
    assert.equal(pulse.cost.rangeText, null);
  });

  it("derives roster presence and workload from claimed_by_actor when claimed (TP-0844)", () => {
    const assignees = [
      { display_name: "Developer", kind: "claude" },
      { display_name: "linus", kind: "codex" },
    ];
    const tasks = [
      {
        identifier: "TP-100",
        title: "Claimed by linus",
        status: "in_progress",
        assignee: { display_name: "Developer", kind: "agent" },
        claimed_by_actor: { display_name: "linus", kind: "codex" },
      },
      {
        identifier: "TP-101",
        title: "Human-assigned but claimed by agent",
        status: "in_review",
        assignee: { display_name: "Terry", kind: "human" },
        claimed_by_actor: { display_name: "Developer", kind: "antigravity" },
      },
      {
        identifier: "TP-102",
        title: "Agent-assigned but claimed by human",
        status: "in_progress",
        assignee: { display_name: "Developer", kind: "agent" },
        claimed_by_actor: { display_name: "Terry", kind: "human" },
      },
    ];

    const roster = deriveAgentRoster({ assignees, tasks, activeTasks: tasks, activeLoaded: true });
    assert.deepEqual(
      roster.map((r) => [r.name, r.platform, r.presence, r.activeTask?.identifier ?? null]),
      [
        ["Developer", "antigravity", "running", "TP-101"],
        ["linus", "codex", "running", "TP-100"],
      ],
    );

    const pulse = buildAgentsPulse(roster, [], tasks, { window: "7d" });
    // TP-100 (in_progress, agent claimer) + TP-101 (in_review, agent claimer); TP-102 is human-claimed so excluded.
    assert.equal(pulse.workload.inProgress, 1);
    assert.equal(pulse.workload.inReview, 1);
    assert.equal(pulse.workload.total, 2);
  });

  it("uses the active claim's platform instead of stale roster kind or generic agent fallback", () => {
    const assignees = [
      { display_name: "Developer", kind: "agent" },
      { display_name: "Reviewer", kind: "claude" },
    ];
    const tasks = [
      {
        identifier: "TP-201",
        title: "Unclaimed in-review card",
        status: "in_review",
        assignee: { display_name: "Developer", kind: "agent" },
      },
      {
        identifier: "TP-202",
        title: "Claimed by antigravity",
        status: "in_progress",
        assignee: { display_name: "Developer", kind: "agent" },
        claimed_by_actor: { display_name: "Developer", kind: "antigravity" },
      },
      {
        identifier: "TP-203",
        title: "Reviewed by codex",
        status: "in_progress",
        assignee: { display_name: "Reviewer", kind: "agent" },
        claimed_by_actor: { display_name: "Reviewer", kind: "codex" },
      },
    ];

    const roster = deriveAgentRoster({ assignees, tasks, activeTasks: tasks, activeLoaded: true });
    assert.deepEqual(
      roster.map((r) => [r.name, r.platform, r.presence, r.activeTask?.identifier ?? null]),
      [
        ["Developer", "antigravity", "running", "TP-202"],
        ["Reviewer", "codex", "running", "TP-203"],
      ],
    );
  });
});
