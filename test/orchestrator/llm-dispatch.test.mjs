/**
 * End-to-end orchestrator dispatch, adapter model injection, same-round Resume
 * locking, and cross-round Rework platform/model switch with transcript replay
 * (TP-0749 / ADR 0055).
 *
 * Run with: node --test test/orchestrator/llm-dispatch.test.mjs
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { runPollOnce } from "../../src/orchestrator/passes.mjs";
import { enqueueCard, readCards } from "../../src/orchestrator/queue.mjs";
import { buildHandoffRow, resolveRoleTarget, runPollTick } from "../../src/orchestrator/runners.mjs";
import { createSessionPool } from "../../src/orchestrator/session.mjs";
import {
  appendWorkerTurn,
  planWorkerCarry,
  readWorkerSessions,
  workerKey,
} from "../../src/orchestrator/worker-session.mjs";

function makeTempEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-llm-dispatch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "loop");
  const appDir = join(dir, "app");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(appDir, { recursive: true });
  const projectsJson = join(dir, "projects.json");
  writeFileSync(
    projectsJson,
    JSON.stringify({ version: 1, projects: [{ project: "P", local_path: appDir }] }),
    "utf8",
  );
  return { dir, stateDir, appDir, projectsJson };
}

function makeFakeRoles(dir, kinds = ["claude", "codex"]) {
  const skillDir = join(dir, "roles", "linus");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: linus\n---\nDeveloper role\n", "utf8");
  const byKind = {};
  for (const kind of kinds) {
    byKind[kind] = { skillDir, workflow: join(skillDir, "SKILL.md"), systemPrompt: null };
  }
  return {
    roles: [
      {
        id: "linus",
        agent: "Linus",
        lanes: ["worker"],
        platform: kinds[0],
        installedOn: kinds,
        variants: byKind,
      },
    ],
    warnings: [],
    director: null,
  };
}

function writeFakeTaskctl(dir, { candidates = [], rules = [], modelsByKind = {} } = {}) {
  const logFile = join(dir, "taskctl-calls.jsonl");
  const script = join(dir, "fake-taskctl.mjs");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, agent: process.env.TASKCTL_AGENT, actorKind: process.env.TASKCTL_ACTOR_KIND }) + "\\n");
const out = (data) => process.stdout.write(JSON.stringify({ ok: true, data }) + "\\n");
const has = (...seq) => {
  for (let i = 0; i <= args.length - seq.length; i += 1) {
    if (seq.every((tok, j) => args[i + j] === tok)) return true;
  }
  return false;
};
if (has("role", "sync")) { out({ changed: false }); process.exit(0); }
if (has("issue", "candidates")) { out({ candidates: ${JSON.stringify(candidates)} }); process.exit(0); }
if (has("issue", "list")) { out({ tasks: [] }); process.exit(0); }
if (has("intake", "list")) { out({ requests: [] }); process.exit(0); }
if (has("llm", "rules", "list")) { out({ rules: ${JSON.stringify(rules)} }); process.exit(0); }
if (has("llm", "models", "list")) { out({ models_by_kind: ${JSON.stringify(modelsByKind)} }); process.exit(0); }
if (has("issue", "claim")) { out({ claimed: true }); process.exit(0); }
if (has("session", "set")) { out({ session: { id: "s-1", seg: "worker", status: "running" } }); process.exit(0); }
if (has("session", "close")) { out({ session: { id: "s-1", seg: "worker", status: "closed" } }); process.exit(0); }
if (has("session", "list")) { out({ sessions: [] }); process.exit(0); }
out({});
`,
    "utf8",
  );
  chmodSync(script, 0o755);
  return {
    cli: script,
    readCalls: () =>
      readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

function writeLivePoolState(stateDir, extraProjects = {}) {
  writeFileSync(
    join(stateDir, "sessions.state.json"),
    JSON.stringify({
      version: 3,
      capabilities: ["worker-sessions"],
      poolPid: process.pid,
      phase: "running",
      heartbeatAt: new Date().toISOString(),
      projects: extraProjects,
    }),
    "utf8",
  );
}

describe("llm-dispatch — joint (actor_kind, model) claim & post-admission batch routing", () => {
  it("claims directly as codex and enqueues requested_model when primary is claude but rule hits codex-only model", async (t) => {
    const f = makeTempEnv(t);
    const roles = makeFakeRoles(f.dir, ["claude", "codex"]);
    writeLivePoolState(f.stateDir);

    const taskctl = writeFakeTaskctl(f.dir, {
      candidates: [
        {
          id: "u-1",
          identifier: "P-0001",
          project: "P",
          kind: "task",
          status: "todo",
          version: 1,
          delivery_round: 1,
          title: "Debug SQLite concurrency lock",
          assignee: "Linus",
          priority: "high",
          labels: ["sqlite"],
        },
        {
          id: "u-2",
          identifier: "P-0002",
          project: "P",
          kind: "task",
          status: "todo",
          version: 1,
          delivery_round: 1,
          title: "Tune button padding",
          assignee: "Linus",
          priority: "low",
          labels: ["ui"],
        },
        {
          id: "u-3",
          identifier: "P-0003",
          project: "P",
          kind: "task",
          status: "todo",
          version: 1,
          delivery_round: 1,
          title: "Over-budget backlog card",
          assignee: "Linus",
          priority: "low",
        },
      ],
      rules: [
        {
          id: "r-codex-o3",
          rank: 0,
          enabled: true,
          name: "Deep backend on o3",
          match_roles: ["Linus"],
          condition_prompt: "SQLite concurrency or locking",
          target_actor_kind: "auto",
          target_model: "o3",
        },
      ],
      modelsByKind: {
        claude: [{ model_id: "claude-sonnet-4-6", available: true }],
        codex: [{ model_id: "o3", available: true }],
      },
    });

    const routerCalls = [];
    const exit = await runPollOnce({
      state: join(f.stateDir, "supervisor.state.json"),
      sessionState: join(f.stateDir, "sessions.state.json"),
      log: join(f.stateDir, "supervisor.log"),
      cli: taskctl.cli,
      projectsJson: f.projectsJson,
      workspace: "shared",
      actorKind: "claude",
      maxConcurrency: 2,
      projectConcurrency: 2,
      roles,
      kindAvailable: (k) => k === "claude" || k === "codex",
      watchCards: async () => ({ ok: true, running: true, owned: false }),
      stopWatch: async () => ({ ok: true }),
      invokeRouter: async (req) => {
        routerCalls.push(req);
        return {
          ok: true,
          text: JSON.stringify({
            decisions: [
              { card: "P-0001", rule_id: "r-codex-o3", reason: "SQLite concurrency lock debugging" },
              { card: "P-0002", rule_id: null, reason: "Simple UI styling" },
            ],
          }),
        };
      },
    });

    assert.equal(exit, 0);
    // Gate 2 + Gate 5: ONLY the 2 admitted cards reached the router, packed in ONE batch call!
    assert.equal(routerCalls.length, 1);
    assert.deepEqual(
      routerCalls[0].items.map((item) => item.identifier),
      ["P-0001", "P-0002"],
      "over-budget P-0003 must never reach semantic router (Gate 2)",
    );

    const calls = taskctl.readCalls();
    const claimP1 = calls.find((c) => c.args.includes("claim") && c.args.includes("P-0001"));
    const claimP2 = calls.find((c) => c.args.includes("claim") && c.args.includes("P-0002"));
    assert.equal(claimP1.args[claimP1.args.indexOf("--actor-kind") + 1], "codex", "P-0001 must be claimed directly as codex");
    assert.equal(claimP2.args[claimP2.args.indexOf("--actor-kind") + 1], "claude", "P-0002 stays on primary claude");

    const queue = readCards(f.stateDir).value.cards;
    const row1 = queue.find((r) => r.card === "P-0001");
    const row2 = queue.find((r) => r.card === "P-0002");
    assert.equal(row1.actor_kind, "codex");
    assert.equal(row1.requested_model, "o3");
    assert.equal(row1.routing_rule_id, "r-codex-o3");
    assert.match(row1.routing_reason, /SQLite concurrency/);
    assert.equal(row2.actor_kind, "claude");
    assert.equal(row2.requested_model, null);
  });

  it("same-round Resume locks the first resolved (actor_kind, requested_model) even after rules change", async (t) => {
    const f = makeTempEnv(t);
    const roles = makeFakeRoles(f.dir, ["claude", "codex"]);

    // Existing round-1 worker record locked to (codex, o3)
    writeLivePoolState(f.stateDir, {
      [workerKey("P-0010", 1)]: {
        kind: "worker-session",
        card: "P-0010",
        round: 1,
        agent: "Linus",
        actorKind: "codex",
        requestedModel: "o3",
        routingRuleId: "r-initial",
        routingReason: "initial round-1 decision",
        sessionId: "th-codex-1",
        worktree: f.appDir,
        status: "idle",
        closedAt: new Date().toISOString(),
      },
    });

    const taskctl = writeFakeTaskctl(f.dir, {
      candidates: [
        {
          id: "u-10",
          identifier: "P-0010",
          project: "P",
          kind: "task",
          status: "todo",
          version: 3,
          delivery_round: 1,
          title: "Answered awaiting card",
          assignee: "Linus",
        },
      ],
      // Rules now point to claude:claude-opus-4-6, which must NOT override same-round lock!
      rules: [
        {
          id: "r-new",
          rank: 0,
          enabled: true,
          match_roles: ["Linus"],
          condition_prompt: "",
          target_actor_kind: "claude",
          target_model: "claude-opus-4-6",
        },
      ],
    });

    let routerInvoked = 0;
    const exit = await runPollOnce({
      state: join(f.stateDir, "supervisor.state.json"),
      sessionState: join(f.stateDir, "sessions.state.json"),
      log: join(f.stateDir, "supervisor.log"),
      cli: taskctl.cli,
      projectsJson: f.projectsJson,
      workspace: "shared",
      actorKind: "claude",
      roles,
      kindAvailable: (k) => k === "claude" || k === "codex",
      watchCards: async () => ({ ok: true, running: true, owned: false }),
      stopWatch: async () => ({ ok: true }),
      invokeRouter: async () => {
        routerInvoked += 1;
        return { ok: true, text: "{}" };
      },
    });

    assert.equal(exit, 0);
    assert.equal(routerInvoked, 0, "same-round resume must never re-invoke semantic router");

    const calls = taskctl.readCalls();
    const claim = calls.find((c) => c.args.includes("claim") && c.args.includes("P-0010"));
    assert.equal(claim.args[claim.args.indexOf("--actor-kind") + 1], "codex");

    const row = readCards(f.stateDir).value.cards.find((r) => r.card === "P-0010");
    assert.equal(row.actor_kind, "codex");
    assert.equal(row.requested_model, "o3");
    assert.equal(row.routing_rule_id, "r-initial");
  });
});

describe("llm-dispatch — pool same-round lock & cross-round Rework switch with transcript replay", () => {
  it("opens fresh session with new model/platform and replays bounded transcript on Rework target change", async (t) => {
    const f = makeTempEnv(t);
    const taskctl = writeFakeTaskctl(f.dir);
    const opened = [];
    const prompts = [];
    let seq = 0;

    const makeFakeKindPool = (actorKind) => ({
      actorKind,
      openSession(options) {
        seq += 1;
        const sid = `${actorKind}-sid-${seq}`;
        opened.push({ actorKind, model: options.model ?? null, sessionId: options.sessionId ?? null, sid });
        let closed = false;
        return {
          actorKind,
          get pid() {
            return process.pid;
          },
          get sessionId() {
            return options.sessionId ?? sid;
          },
          get closed() {
            return closed;
          },
          async send(prompt) {
            prompts.push({ actorKind, model: options.model ?? null, prompt });
            return { ok: true, result: `done on ${actorKind}:${options.model ?? "default"}`, sessionId: options.sessionId ?? sid };
          },
          async close() {
            closed = true;
          },
        };
      },
      async close() {},
    });

    const pool = createSessionPool({
      opts: {
        state: join(f.stateDir, "supervisor.state.json"),
        sessionState: join(f.stateDir, "sessions.state.json"),
        cli: taskctl.cli,
        actorKind: "claude",
        home: f.dir,
        cpuSampler: { sample: () => 10 },
      },
      kindPools: new Map([
        ["claude", makeFakeKindPool("claude")],
        ["codex", makeFakeKindPool("codex")],
      ]),
    });
    t.after(() => pool.stop());
    await pool.start();

    // Round 1: dispatched to claude:claude-sonnet-4-6
    const r1Key = workerKey("P-0020", 1);
    enqueueCard(f.stateDir, {
      card: "P-0020",
      role: "worker",
      agent: "Linus",
      actor_kind: "claude",
      requested_model: "claude-sonnet-4-6",
      routing_rule_id: "r-sonnet",
      routing_reason: "round 1 default",
      project: "P",
      project_dir: f.appDir,
      target_dir: f.appDir,
      round: 1,
      worker_key: r1Key,
      handoff: "Implement feature round 1",
    });
    await pool.tick();
    appendWorkerTurn(f.stateDir, r1Key, { kind: "result", text: "ROUND1_TRANSCRIPT_MARKER_XYZ" });

    assert.equal(opened.length, 1);
    assert.equal(opened[0].actorKind, "claude");
    assert.equal(opened[0].model, "claude-sonnet-4-6");
    assert.equal(opened[0].sessionId, null);

    // Verify sessions.state.json persisted routing provenance for round 1
    const storedR1 = readWorkerSessions(f.stateDir).workers[r1Key];
    assert.equal(storedR1.actorKind, "claude");
    assert.equal(storedR1.requestedModel, "claude-sonnet-4-6");
    assert.equal(storedR1.routingRuleId, "r-sonnet");

    // Verify taskctl session set received --requested-model / --routing-rule-id / --routing-reason
    const sets1 = taskctl.readCalls().filter((c) => c.args.includes("session") && c.args.includes("set"));
    const r1Set = sets1.find((c) => c.args.includes("--requested-model"));
    assert.ok(r1Set, "session set must include --requested-model");
    assert.equal(r1Set.args[r1Set.args.indexOf("--requested-model") + 1], "claude-sonnet-4-6");
    assert.equal(r1Set.args[r1Set.args.indexOf("--routing-rule-id") + 1], "r-sonnet");
    assert.equal(r1Set.args[r1Set.args.indexOf("--routing-reason") + 1], "round 1 default");

    // Round 2 Rework: rules changed to route to codex:o3!
    // Must NOT rekey the live claude session; must open a fresh codex session with model="o3"
    // and inject round 1's bounded transcript into the replay prompt!
    const r2Key = workerKey("P-0020", 2);
    enqueueCard(f.stateDir, {
      card: "P-0020",
      role: "worker",
      agent: "Linus",
      actor_kind: "codex",
      requested_model: "o3",
      routing_rule_id: "r-rework-o3",
      routing_reason: "escalated rework to o3",
      project: "P",
      project_dir: f.appDir,
      target_dir: f.appDir,
      round: 2,
      worker_key: r2Key,
      rework: true,
      carry_from_round: 1,
      handoff: "Fix review findings in round 2",
    });
    await pool.tick();

    assert.equal(opened.length, 2, "rework platform/model switch must open a fresh native session");
    assert.equal(opened[1].actorKind, "codex");
    assert.equal(opened[1].model, "o3");
    assert.equal(opened[1].sessionId, null, "cross-platform rework never resumes the old native id");
    assert.match(prompts[1].prompt, /ROUND1_TRANSCRIPT_MARKER_XYZ/, "must replay round 1 bounded transcript");
    assert.match(prompts[1].prompt, /rework round 2/i);

    // Round 3 Rework on same platform (codex) but DIFFERENT model (gpt-5.3-codex):
    // Must also open a fresh session with model="gpt-5.3-codex" and replay bounded transcript!
    appendWorkerTurn(f.stateDir, r2Key, { kind: "result", text: "ROUND2_CODEX_TRANSCRIPT_ABC" });
    const r3Key = workerKey("P-0020", 3);
    enqueueCard(f.stateDir, {
      card: "P-0020",
      role: "worker",
      agent: "Linus",
      actor_kind: "codex",
      requested_model: "gpt-5.3-codex",
      routing_rule_id: "r-rework-53",
      routing_reason: "switch codex model",
      project: "P",
      project_dir: f.appDir,
      target_dir: f.appDir,
      round: 3,
      worker_key: r3Key,
      rework: true,
      carry_from_round: 2,
      handoff: "Round 3 adjustments",
    });
    await pool.tick();

    assert.equal(opened.length, 3, "same-platform model switch on rework must open a fresh session");
    assert.equal(opened[2].actorKind, "codex");
    assert.equal(opened[2].model, "gpt-5.3-codex");
    assert.equal(opened[2].sessionId, null);
    assert.match(prompts[2].prompt, /ROUND2_CODEX_TRANSCRIPT_ABC/);

    // Round 4 Rework with UNCHANGED (codex, gpt-5.3-codex):
    // Must rekey live session in place (no 4th openSession)!
    const r4Key = workerKey("P-0020", 4);
    enqueueCard(f.stateDir, {
      card: "P-0020",
      role: "worker",
      agent: "Linus",
      actor_kind: "codex",
      requested_model: "gpt-5.3-codex",
      routing_rule_id: "r-rework-53",
      routing_reason: "same model",
      project: "P",
      project_dir: f.appDir,
      target_dir: f.appDir,
      round: 4,
      worker_key: r4Key,
      rework: true,
      carry_from_round: 3,
      handoff: "Round 4 same model",
    });
    await pool.tick();

    assert.equal(opened.length, 3, "unchanged (actorKind, requestedModel) on rework must rekey live session in place");
    assert.match(prompts[3].prompt, /rework round 4/i);

    await pool.stop();
  });

  it("resolveRoleTarget & buildHandoffRow honor feasible routing overrides and reject infeasible ones", (t) => {
    const f = makeTempEnv(t);
    const roles = makeFakeRoles(f.dir, ["claude", "codex"]);
    const opts = { actorKind: "claude", roles, kindAvailable: (k) => k === "claude" || k === "codex" };
    const card = { identifier: "P-50", assignee: "Linus", kind: "task" };
    const action = { identifier: "P-50", agent: "Linus" };

    const routed = buildHandoffRow({
      opts,
      config: {},
      action,
      card,
      round: 1,
      resident: true,
      routing: { actorKind: "codex", requestedModel: "o3", routingRuleId: "r1", routingReason: "cross-platform" },
    });
    assert.equal(routed.actor_kind, "codex");
    assert.equal(routed.requested_model, "o3");
    assert.equal(routed.routing_rule_id, "r1");
    assert.equal(routed.routing_reason, "cross-platform");

    // Infeasible platform (pi not installed) falls back to role's preferred platform (claude)
    const infeasible = resolveRoleTarget(opts, {}, action, card, {
      actorKind: "pi",
      requestedModel: "o3",
    });
    assert.equal(infeasible.actorKind, "claude");
  });
});
