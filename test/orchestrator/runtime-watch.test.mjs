/**
 * Real-time supervisor runtime watcher tests (TP-0837).
 *
 * Covers:
 * - Fast-path stat polling for local LLM config files (`claude`, `codex`, `pi`)
 *   with per-kind debounce, single-flight coalescing, and strict isolation
 *   (unchanged platforms are never probed)
 * - Continuous Agent CLI availability (`availableKinds`) and Role Skills tree
 *   monitoring with immediate `syncRoleCatalogAsync`, affected-kind model sync,
 *   and structured logs
 * - Slow-path configurable periodic fallback for configless platforms
 *   (`antigravity`), with zero `taskctl` writes on unchanged content hash and
 *   drain-on-config-change recycling when models change
 * - Enabled `llm_routing_rules` warning diagnostics (`routing_rule_model_unavailable`)
 *   reflected in status snapshots without deleting user rules
 * - End-to-end `runSession` wiring with `config-reload` (`MEERKAT_TASKPANEL_MODEL_SYNC_MS`,
 *   `MEERKAT_TASKPANEL_AGENT_KIND_ORDER`, `MEERKAT_TASKPANEL_ROLES_DIR`) and
 *   `sessions.state.json` / `probeSupervisor` snapshot propagation
 *
 * Run with: node --test test/orchestrator/runtime-watch.test.mjs
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import { LOOP_ENV } from "../../src/foundation/constants.mjs";
import { syncModelCatalog } from "../../src/orchestrator/model-catalog.mjs";
import { parseArgs } from "../../src/orchestrator/options.mjs";
import {
  createRuntimeWatcher,
  diffRoleSets,
  rolesSkillsFingerprint,
} from "../../src/orchestrator/runtime-watch.mjs";
import { runSession } from "../../src/orchestrator/session.mjs";
import { probeSupervisor } from "../../src/orchestrator/status.mjs";

const tempDirs = [];
let bumpTick = 0;

function makeTempDir(prefix = "tp-runtime-watch-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeAndBump(file, text) {
  writeFileSync(file, text, "utf8");
  bumpTick += 2;
  const future = new Date(Date.now() + bumpTick * 1000);
  utimesSync(file, future, future);
}

async function waitFor(predicate, { timeoutMs = 3_000, stepMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error("condition not met before deadline");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

function installBaseSkills(home, actorKind = "claude") {
  const root = join(home, `.${actorKind}`, "skills");
  for (const name of ["director", "meerkat-cli"]) {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }
}

function installRoleSkill(home, kind, roleId, agent = roleId) {
  const dir = join(home, `.${kind}`, "skills", roleId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "role.json"),
    JSON.stringify({ schema: "meerkat-role", id: roleId, agent, lanes: ["worker"] }),
  );
  writeFileSync(join(dir, "SKILL.md"), `# ${agent}\n`);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSyncSafe(dir);
});

describe("runtime-watch — fast-path per-kind LLM config debounce & single-flight", () => {
  it("debounces rapid local config edits, probes ONLY the changed kind, coalesces single-flight reruns, and invalidates that kind", async (t) => {
    const home = makeTempDir("tp-rw-fast-");
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });

    const claudeSettings = join(home, ".claude", "settings.json");
    const codexConfig = join(home, ".codex", "config.toml");
    const piSettings = join(home, ".pi", "agent", "settings.json");
    writeAndBump(claudeSettings, JSON.stringify({ model: "sonnet" }));
    writeAndBump(codexConfig, 'model = "o3"\n');
    writeAndBump(piSettings, JSON.stringify({ defaultModel: "claude-sonnet-4-6" }));

    const probedKinds = [];
    const invalidated = [];
    const logs = [];
    let releaseFirstClaude = null;
    let activeClaudeProbes = 0;
    let maxConcurrentClaudeProbes = 0;

    const watcher = createRuntimeWatcher({
      opts: { actorKind: "claude", home, dryRun: false },
      stateDir,
      home,
      watchIntervalMs: 20,
      debounceMs: 40,
      modelSyncMs: 0,
      initialSync: false,
      probeAvailableKinds: () => new Set(["claude", "codex", "pi"]),
      syncRoleCatalogFn: async () => ({ ok: true }),
      readRoutingRulesFn: async () => ({ ok: true, rules: [] }),
      onInvalidateKind: async (kind, info) => {
        invalidated.push({ kind, reason: info.reason });
      },
      syncModelCatalogFn: async ({ kinds }) => {
        probedKinds.push([...kinds]);
        if (kinds.includes("claude")) {
          activeClaudeProbes += 1;
          maxConcurrentClaudeProbes = Math.max(maxConcurrentClaudeProbes, activeClaudeProbes);
          if (probedKinds.filter((k) => k[0] === "claude").length === 1) {
            await new Promise((resolve) => {
              releaseFirstClaude = resolve;
            });
          }
          activeClaudeProbes -= 1;
        }
        return {
          ok: true,
          synced: 1,
          unchanged: 0,
          failed: 0,
          changedKinds: [...kinds],
          results: Object.fromEntries(
            kinds.map((k) => [
              k,
              {
                actor_kind: k,
                ok: true,
                status: "probed",
                synced: true,
                hash: `h-${k}-${probedKinds.length}`,
                models: [{ model_id: `${k}-m1`, available: true }],
              },
            ]),
          ),
        };
      },
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => watcher.stop());
    watcher.start();

    // 1. Rapid burst edits to ~/.claude/settings.json within debounce window -> coalesced into ONE claude probe!
    writeAndBump(claudeSettings, JSON.stringify({ model: "opus" }));
    await new Promise((r) => setTimeout(r, 10));
    writeAndBump(claudeSettings, JSON.stringify({ model: "haiku" }));

    await waitFor(() => releaseFirstClaude !== null);
    assert.deepEqual(probedKinds, [["claude"]], "only changed claude was probed; codex & pi untouched");
    assert.deepEqual(invalidated, [{ kind: "claude", reason: "llm_config_changed" }]);

    // 2. While the first claude probe is STILL in flight, edit claude config twice more -> single-flight queues ONE rerun!
    writeAndBump(claudeSettings, JSON.stringify({ model: "claude-opus-4-6" }));
    await new Promise((r) => setTimeout(r, 60));
    writeAndBump(claudeSettings, JSON.stringify({ model: "claude-sonnet-4-6" }));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(maxConcurrentClaudeProbes, 1, "single-flight must never overlap two probes for the same kind");

    releaseFirstClaude();
    await waitFor(() => probedKinds.filter((k) => k[0] === "claude").length === 2);
    assert.equal(maxConcurrentClaudeProbes, 1, "still strictly single-flight per kind");
    assert.equal(
      probedKinds.some((k) => k.includes("codex") || k.includes("pi") || k.includes("antigravity")),
      false,
      "unchanged platforms must never be probed on claude config edit",
    );

    // 3. Edit ~/.codex/config.toml -> triggers ONLY codex!
    writeAndBump(codexConfig, 'model = "gpt-5.3-codex"\n');
    await waitFor(() => probedKinds.some((k) => k[0] === "codex"));
    assert.equal(
      probedKinds.filter((k) => k[0] === "pi").length,
      0,
      "pi still untouched after codex edit",
    );
    assert.ok(invalidated.some((entry) => entry.kind === "codex" && entry.reason === "llm_config_changed"));

    // 4. Edit ~/.pi/agent/settings.json -> triggers ONLY pi!
    writeAndBump(piSettings, JSON.stringify({ defaultModel: "gpt-5.3-codex" }));
    await waitFor(() => probedKinds.some((k) => k[0] === "pi"));
    assert.ok(invalidated.some((entry) => entry.kind === "pi" && entry.reason === "llm_config_changed"));

    watcher.stop();
    await watcher.drain(1_000);
  });
});

describe("runtime-watch — CLI availability, Role Skills, slow-path fallback & rule warnings", () => {
  it("tracks CLI online/offline transitions and Role Skills add/remove with immediate role sync, model sync, and structured logs", async (t) => {
    const home = makeTempDir("tp-rw-roles-");
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true });
    installRoleSkill(home, "claude", "developer", "Developer");

    let liveKinds = new Set(["claude"]);
    const roleSyncHistory = [];
    const modelSyncHistory = [];
    const invalidated = [];
    const logs = [];
    const snapshots = [];

    const watcher = createRuntimeWatcher({
      opts: { actorKind: "claude", home, dryRun: false },
      stateDir,
      home,
      watchIntervalMs: 20,
      debounceMs: 10,
      modelSyncMs: 0,
      initialSync: false,
      probeAvailableKinds: () => new Set(liveKinds),
      syncRoleCatalogFn: async ({ roleSet }) => {
        roleSyncHistory.push(roleSet.roles.map((r) => r.agent).sort());
        return { ok: true };
      },
      syncModelCatalogFn: async ({ kinds }) => {
        modelSyncHistory.push([...kinds]);
        return {
          ok: true,
          synced: 1,
          unchanged: 0,
          failed: 0,
          changedKinds: [...kinds],
          results: Object.fromEntries(
            kinds.map((k) => [
              k,
              {
                actor_kind: k,
                ok: liveKinds.has(k),
                status: liveKinds.has(k) ? "probed" : "not_installed",
                synced: true,
                hash: `h-${k}-${liveKinds.has(k)}`,
                models: [{ model_id: `${k}-default`, available: liveKinds.has(k) }],
              },
            ]),
          ),
        };
      },
      readRoutingRulesFn: async () => ({
        ok: true,
        rules: [
          {
            id: "r-codex",
            enabled: true,
            name: "Codex rule",
            target_actor_kind: "codex",
            target_model: "codex-default",
          },
        ],
      }),
      onInvalidateKind: async (kind, info) => {
        invalidated.push({ kind, reason: info.reason });
      },
      onSnapshot: (snap) => snapshots.push(snap),
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => watcher.stop());
    watcher.start();

    // 1. Codex CLI comes online -> logs platform_availability_changed, syncs role catalog and codex models.
    liveKinds = new Set(["claude", "codex"]);
    await waitFor(() => modelSyncHistory.some((k) => k[0] === "codex") && roleSyncHistory.length >= 1);
    assert.ok(
      logs.some(
        (e) =>
          e.meta?.event === "platform_availability_changed" &&
          e.meta?.added?.includes("codex"),
      ),
    );
    assert.deepEqual(watcher.snapshot().availableKinds, ["claude", "codex"]);

    // 2. Add a new Role Skill (`tester`) under ~/.codex/skills -> real-time role catalog refresh & structured log!
    const testerDir = installRoleSkill(home, "codex", "tester", "Tester");
    await waitFor(() => roleSyncHistory.some((agents) => agents.includes("Tester")));
    assert.ok(
      logs.some(
        (e) =>
          e.meta?.event === "role_catalog_changed" &&
          e.meta?.reason === "skills_changed" &&
          e.meta?.added?.includes("Tester"),
      ),
    );
    assert.deepEqual(watcher.snapshot().roles.sort(), ["Developer", "Tester"]);

    // 3. Remove `tester` Role Skill -> real-time role catalog refresh logs removal.
    rmSync(testerDir, { recursive: true, force: true });
    await waitFor(() => !watcher.snapshot().roles.includes("Tester"));
    assert.ok(
      logs.some(
        (e) =>
          e.meta?.event === "role_catalog_changed" &&
          e.meta?.removed?.includes("Tester"),
      ),
    );

    // 4. Codex CLI goes offline -> logs platform_availability_changed, invalidates codex pool,
    //    syncs codex models, AND emits routing_rule_model_unavailable warning for `r-codex` without deleting it!
    liveKinds = new Set(["claude"]);
    await waitFor(() =>
      logs.some(
        (e) =>
          e.meta?.event === "routing_rule_model_unavailable" &&
          e.meta?.ruleId === "r-codex",
      ),
    );
    assert.ok(invalidated.some((e) => e.kind === "codex" && e.reason === "platform_offline"));
    assert.equal(watcher.snapshot().unavailableRules.length, 1);
    assert.equal(watcher.snapshot().unavailableRules[0].ruleId, "r-codex");
    assert.equal(watcher.snapshot().unavailableRules[0].reason, "platform_unavailable");
    assert.ok(snapshots.length > 0);
  });

  it("slow-path fallback probes configless antigravity periodically, writes zero taskctl syncs when hash unchanged, and recycles when models change", async (t) => {
    const home = makeTempDir("tp-rw-slow-");
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true });

    let agyModels = [
      { model_id: "gemini-3-pro", display_name: "Gemini 3 Pro", is_default: true, source: "cli_probe", available: true },
    ];
    let probeRuns = 0;
    const taskctlWrites = [];
    const invalidated = [];

    const watcher = createRuntimeWatcher({
      opts: { actorKind: "claude", home, dryRun: false },
      stateDir,
      home,
      watchIntervalMs: 0,
      modelSyncMs: 55,
      initialSync: true,
      slowPathKinds: ["antigravity"],
      probeAvailableKinds: () => new Set(["antigravity"]),
      onInvalidateKind: async (kind, info) => {
        invalidated.push({ kind, reason: info.reason });
      },
      readRoutingRulesFn: async () => ({ ok: true, rules: [] }),
      syncModelCatalogFn: async (input) => {
        probeRuns += 1;
        // Drive the real content-hash idempotency path inside syncModelCatalog by returning a
        // synthetic fake probe result through `runAsync` + cached hash via a tiny fake `agy` bin or direct syncModelCatalog!
        // Here we invoke the real `syncModelCatalog` with a fake `spawn` for `agy` to exercise zero-write hash idempotency end-to-end.
        const { EventEmitter } = await import("node:events");
        const { PassThrough } = await import("node:stream");
        return syncModelCatalog({
          ...input,
          installed: { antigravity: true },
          spawn: () => {
            const child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.stdin = new PassThrough();
            child.kill = () => child.emit("exit", 0, null);
            child.stdin.setEncoding("utf8");
            child.stdin.on("data", (chunk) => {
              for (const line of String(chunk).split("\n").filter(Boolean)) {
                const msg = JSON.parse(line);
                if (msg.method === "initialize") {
                  child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })}\n`);
                } else if (msg.method === "session/new") {
                  child.stdout.write(
                    `${JSON.stringify({
                      jsonrpc: "2.0",
                      id: msg.id,
                      result: {
                        sessionId: "agy-1",
                        models: {
                          currentModelId: agyModels[0].model_id,
                          availableModels: agyModels.map((m) => ({ modelId: m.model_id, name: m.display_name })),
                        },
                      },
                    })}\n`,
                  );
                } else if (msg.method === "session/close") {
                  child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
                }
              }
            });
            return child;
          },
          runAsync: async (_opts, _agent, args, optsArg) => {
            taskctlWrites.push({ args, input: optsArg?.input });
            return { ok: true, data: { changed: true } };
          },
        });
      },
    });
    t.after(() => watcher.stop());
    watcher.start();

    // Wait for initial probe + at least 2 periodic ticks with unchanged models.
    await waitFor(() => probeRuns >= 3);
    assert.equal(
      taskctlWrites.length,
      1,
      "unchanged antigravity model catalog must produce ZERO extra taskctl writes after initial sync",
    );
    assert.equal(invalidated.length, 0, "startup initial sync must not recycle an empty pool");

    // Simulate user switching model in Antigravity client -> next slow-path tick syncs AND triggers recycle!
    agyModels = [
      { model_id: "gemini-3-flash", display_name: "Gemini 3 Flash", is_default: true, source: "cli_probe", available: true },
    ];
    await waitFor(() => taskctlWrites.length === 2 && invalidated.length === 1);
    assert.deepEqual(invalidated[0], { kind: "antigravity", reason: "model_catalog_changed" });

    // Reschedule slow-path to 0 via onConfigReload -> stops further periodic probes.
    watcher.onConfigReload({ changed: [LOOP_ENV.MODEL_SYNC_MS] });
    watcher.rescheduleModelSync(0);
    const runsAfterDisable = probeRuns;
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(probeRuns, runsAfterDisable, "MEERKAT_TASKPANEL_MODEL_SYNC_MS=0 stops periodic fallback");
  });

  it("wires runSession with runtimeWatch, config-reload, pool recycle, and status snapshot end-to-end", async (t) => {
    const home = makeTempDir("tp-rw-session-");
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true });
    installBaseSkills(home, "claude");
    installRoleSkill(home, "claude", "developer", "Developer");
    const cfg = join(home, ".env.claude");
    writeFileSync(cfg, "MEERKAT_TASKPANEL_MODEL_SYNC_MS=0\n");

    const claudeSettings = join(home, ".claude", "settings.json");
    writeAndBump(claudeSettings, JSON.stringify({ model: "sonnet" }));

    const opts = parseArgs(
      [
        "--actor-kind",
        "claude",
        "--home",
        home,
        "--config",
        cfg,
        "--state",
        join(stateDir, "supervisor.state.json"),
        "--session-poll-ms",
        "50",
      ],
      { HOME: home },
    );

    let syncCalls = [];
    const roleSyncs = [];
    const logs = [];
    const controller = new AbortController();
    const fakeKindPool = {
      actorKind: "claude",
      invalidations: [],
      openSession(openOpts) {
        return {
          sessionId: "s-1",
          cwd: openOpts.cwd,
          actorKind: "claude",
          closed: false,
          exited: false,
          async send() {
            return { ok: true, sessionId: "s-1", result: "ok" };
          },
          async interrupt() {},
          async close() {
            this.closed = true;
            this.exited = true;
          },
        };
      },
      async invalidate(info) {
        this.invalidations.push(info);
        return { ok: true, actorKind: "claude", closed: 0, draining: 0, serversClosed: 1, serversDraining: 0 };
      },
      async close() {},
    };

    const runPromise = runSession(opts, {
      signal: controller.signal,
      kindPool: fakeKindPool,
      log: (line, meta) => logs.push({ line, meta }),
      syncModels: true,
      initialModelSync: false,
      runtimeWatchIntervalMs: 20,
      runtimeWatchDebounceMs: 25,
      configWatchIntervalMs: 20,
      probeAvailableKinds: () => new Set(["claude"]),
      syncRoleCatalog: async ({ roleSet }) => {
        roleSyncs.push(roleSet.roles.map((r) => r.agent));
        return { ok: true };
      },
      syncModelCatalog: async ({ kinds }) => {
        syncCalls.push([...kinds]);
        return {
          ok: true,
          synced: 1,
          unchanged: 0,
          failed: 0,
          changedKinds: [...kinds],
          results: {
            [kinds[0]]: {
              actor_kind: kinds[0],
              ok: true,
              status: "probed",
              synced: true,
              hash: `h-${syncCalls.length}`,
              models: [{ model_id: "claude-opus-4-6", available: true }],
            },
          },
        };
      },
      readRoutingRules: async () => ({ ok: true, rules: [] }),
    });
    t.after(async () => {
      controller.abort();
      await runPromise;
    });

    await waitFor(() => {
      try {
        const raw = JSON.parse(readFileSync(join(stateDir, "sessions.state.json"), "utf8"));
        return raw.phase === "running" && Array.isArray(raw.runtimeWatch?.availableKinds);
      } catch {
        return false;
      }
    });

    // Edit ~/.claude/settings.json -> runSession detects, probes ONLY claude, recycles claude pool, updates status!
    writeAndBump(claudeSettings, JSON.stringify({ model: "opus" }));
    await waitFor(() => syncCalls.length === 1 && fakeKindPool.invalidations.length === 1);
    assert.deepEqual(syncCalls[0], ["claude"]);

    // Verify `probeSupervisor` reflects the live runtimeWatch snapshot from sessions.state.json!
    const report = probeSupervisor(opts, { run: () => ({ status: 1, stdout: "", stderr: "" }) });
    assert.deepEqual(report.pool.runtimeWatch?.availableKinds, ["claude"]);
    assert.equal(report.pool.runtimeWatch?.kindGenerations?.claude, 1);
    assert.equal(report.pool.runtimeWatch?.lastRecycle?.actorKind, "claude");

    // Hot-reload AGENT_KIND_ORDER in .env.claude -> immediately triggers role refresh in runSession!
    writeAndBump(cfg, "MEERKAT_TASKPANEL_MODEL_SYNC_MS=0\nMEERKAT_TASKPANEL_AGENT_KIND_ORDER=codex,claude\n");
    await waitFor(() => roleSyncs.length >= 1);
    assert.ok(
      logs.some((e) => e.meta?.event === "role_catalog_changed" && e.meta?.reason === "config_reloaded"),
    );

    controller.abort();
    const exit = await runPromise;
    assert.equal(exit, 0);
  });

  it("rolesSkillsFingerprint and diffRoleSets detect role additions, removals, and platform updates", () => {
    const home = makeTempDir("tp-rw-fp-");
    const fp0 = rolesSkillsFingerprint({ home, primaryKind: "claude", kindOrder: "claude,codex" });
    const dir = installRoleSkill(home, "claude", "dev", "Developer");
    const fp1 = rolesSkillsFingerprint({ home, primaryKind: "claude", kindOrder: "claude,codex" });
    assert.notEqual(fp0, fp1);

    const fpOrder = rolesSkillsFingerprint({ home, primaryKind: "claude", kindOrder: "claude,pi,codex" });
    assert.notEqual(fp1, fpOrder);

    writeAndBump(join(dir, "SKILL.md"), "# Updated Dev\n");
    const fp2 = rolesSkillsFingerprint({ home, primaryKind: "claude", kindOrder: "claude,codex" });
    assert.notEqual(fp1, fp2);

    const diff = diffRoleSets(
      [{ agent: "Developer", platform: "claude", installedOn: ["claude"], lanes: ["worker"], workflow: "/a" }],
      [
        { agent: "Developer", platform: "claude", installedOn: ["claude", "codex"], lanes: ["worker"], workflow: "/a" },
        { agent: "Tester", platform: "codex", installedOn: ["codex"], lanes: ["worker"], workflow: "/b" },
      ],
    );
    assert.deepEqual(diff, { added: ["Tester"], removed: [], updated: ["Developer"], changed: true });
  });
});
