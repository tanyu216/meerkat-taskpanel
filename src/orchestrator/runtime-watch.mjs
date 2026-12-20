/**
 * Real-time supervisor runtime watcher for Agent platforms, Role Skills, and
 * per-platform LLM model catalogs (TP-0837).
 *
 * Architecture:
 *   - **Fast path (1–2 s `statSync` polling, never `fs.watch`, TS-29):**
 *     1. Watches local LLM configuration files grouped by `actor_kind`
 *        (`claude`, `codex`, `pi`), debouncing rapid saves per kind and
 *        running per-kind single-flight `syncModelCatalog({ kinds: [kind] })`
 *        so edits only probe the affected platform.
 *     2. Continuously monitors `availableKinds` (CLI PATH availability) and
 *        Role Skills directories (`role.json` / `SKILL.md` stat fingerprints),
 *        triggering non-blocking `syncRoleCatalogAsync` and affected-kind model
 *        catalog syncs immediately when platforms or skills change.
 *     3. Integrates with `config-reload.mjs` (`onConfigReload`) when
 *        `MEERKAT_TASKPANEL_AGENT_KIND_ORDER`, `MEERKAT_TASKPANEL_ROLES_DIR`,
 *        or `MEERKAT_TASKPANEL_MODEL_SYNC_MS` changes.
 *   - **Slow path (configurable low-frequency periodic fallback):**
 *     Probes configless/dynamic platforms (such as `antigravity`) through the
 *     same per-kind single-flight coordinator. Content-hash idempotency ensures
 *     zero `taskctl llm models sync` writes when nothing changed.
 *   - **Drain-on-config-change & routing rule diagnostics:**
 *     Invokes `onInvalidateKind(kind, { reason })` whenever a platform's local
 *     LLM config or synced model catalog changes (or CLI goes offline), and
 *     checks enabled `llm_routing_rules` against the latest catalog/platforms
 *     to emit deduplicated `routing_rule_model_unavailable` warnings without
 *     ever mutating or deleting user rules.
 *
 * Node builtins only; speaks to the board only through `taskctl` (TS-10).
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { AGENT_DIRS } from "../foundation/agent-paths.mjs";
import { LLM_MODEL_ACTOR_KINDS } from "../foundation/board-vocabulary.mjs";
import {
  BOARD_ACTOR_ID,
  LOOP_ENV,
  SYSTEM_KIND,
  UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import {
  MODEL_PROBE_TIMEOUT_MS,
  findUnavailableRoutingRules,
} from "../foundation/llm-routing.mjs";
import {
  DEFAULT_MODEL_SYNC_MS,
  PLATFORM_WATCH_DEBOUNCE_MS,
  PLATFORM_WATCH_INTERVAL_MS,
  SUPERVISOR_VERDICT,
} from "../foundation/loop-state.mjs";
import { effectiveKindOrder, loadRoles } from "../foundation/roles.mjs";

import { readJsonFile } from "./loop-store.mjs";
import {
  configMtimeFingerprint,
  modelCatalogCacheFile,
  modelCatalogConfigPathsByKind,
  syncModelCatalog,
} from "./model-catalog.mjs";
import { availableKinds } from "./platforms.mjs";
import { syncRoleCatalogAsync } from "./role-sync.mjs";
import { drainInFlight, runCliAsync } from "./runtime.mjs";

function statSignature(filePath, statFn) {
  try {
    const info = statFn(filePath);
    return `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
  } catch {
    return SUPERVISOR_VERDICT.ABSENT;
  }
}

/**
 * Cheap `statSync` + shallow `readdirSync` fingerprint of the role skill trees
 * (explicit `--roles-dir` or `<home>/<agent-dir>/skills/<role>/{role.json,SKILL.md}`)
 * plus the effective routing order. Never uses `fs.watch` (TS-29).
 *
 * @param {{
 *   home?: string|null,
 *   primaryKind?: string|null,
 *   kindOrder?: string|string[]|null,
 *   explicitDir?: string|null,
 *   stat?: typeof statSync,
 *   readdir?: typeof readdirSync,
 *   exists?: typeof existsSync,
 * }} [input]
 * @returns {string}
 */
export function rolesSkillsFingerprint(input = {}) {
  const statFn = typeof input.stat === "function" ? input.stat : statSync;
  const readdirFn = typeof input.readdir === "function" ? input.readdir : readdirSync;
  const existsFn = typeof input.exists === "function" ? input.exists : existsSync;
  const primaryKind = typeof input.primaryKind === "string" && input.primaryKind !== ""
    ? input.primaryKind
    : LLM_MODEL_ACTOR_KINDS[0];
  const order = effectiveKindOrder(primaryKind, input.kindOrder);
  const explicitDir =
    typeof input.explicitDir === "string" && input.explicitDir.trim() !== ""
      ? input.explicitDir.trim()
      : null;

  const parts = [`primary=${primaryKind}`, `order=${order.join(",")}`, `explicit=${explicitDir ?? ""}`];

  const scanRoot = (label, dir) => {
    if (!existsFn(dir)) {
      parts.push(`${label}:absent`);
      return;
    }
    parts.push(`${label}:dir:${statSignature(dir, statFn)}`);
    let entries;
    try {
      entries = readdirFn(dir, { withFileTypes: true });
    } catch {
      parts.push(`${label}:unreadable`);
      return;
    }
    const names = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
    for (const name of names) {
      const skillDir = join(dir, name);
      parts.push(
        `${label}/${name}:role=${statSignature(join(skillDir, "role.json"), statFn)}` +
          `,skill=${statSignature(join(skillDir, "SKILL.md"), statFn)}`,
      );
    }
  };

  if (explicitDir !== null) {
    scanRoot("explicit", explicitDir);
  } else if (typeof input.home === "string" && input.home.trim() !== "") {
    const home = input.home.trim();
    for (const kind of order) {
      const skillsDir = join(home, AGENT_DIRS[kind] ?? `.${kind}`, "skills");
      scanRoot(kind, skillsDir);
    }
  }

  return createHash("sha256").update(parts.join("|")).digest("hex");
}

/**
 * Diff two discovered role lists (`loadRoles().roles`) into added, removed,
 * and updated role agent names.
 *
 * @param {readonly object[]} previousRoles
 * @param {readonly object[]} nextRoles
 * @returns {{added: string[], removed: string[], updated: string[], changed: boolean}}
 */
export function diffRoleSets(previousRoles, nextRoles) {
  const summarize = (list) => {
    const map = new Map();
    for (const role of Array.isArray(list) ? list : []) {
      const agent = String(role?.agent ?? role?.id ?? "").trim();
      if (agent === "") continue;
      const installed = Array.isArray(role.installedOn) ? [...role.installedOn].sort().join(",") : "";
      const lanes = Array.isArray(role.lanes) ? [...role.lanes].sort().join(",") : "";
      const sig = `${role.platform ?? ""}|${installed}|${lanes}|${role.workflow ?? ""}`;
      map.set(agent, sig);
    }
    return map;
  };

  const prev = summarize(previousRoles);
  const next = summarize(nextRoles);
  const added = [];
  const removed = [];
  const updated = [];

  for (const [agent, sig] of next.entries()) {
    if (!prev.has(agent)) added.push(agent);
    else if (prev.get(agent) !== sig) updated.push(agent);
  }
  for (const agent of prev.keys()) {
    if (!next.has(agent)) removed.push(agent);
  }

  added.sort();
  removed.sort();
  updated.sort();
  return {
    added,
    removed,
    updated,
    changed: added.length > 0 || removed.length > 0 || updated.length > 0,
  };
}

/**
 * Create the real-time supervisor watcher coordinating fast-path local LLM
 * config / CLI availability / role-skill stat polling, slow-path periodic
 * model probing, resident pool drain-on-config-change, and routing-rule
 * unavailability warnings.
 *
 * @param {{
 *   opts: object,
 *   stateDir?: string|null,
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 *   bins?: Record<string, string>,
 *   log?: (line: string, meta?: object) => void,
 *   now?: () => number,
 *   watchIntervalMs?: number,
 *   debounceMs?: number,
 *   modelSyncMs?: number,
 *   syncModels?: boolean,
 *   syncRoles?: boolean,
 *   initialSync?: boolean,
 *   slowPathKinds?: readonly string[],
 *   onInvalidateKind?: (kind: string, info: {reason: string}) => Promise<unknown>|unknown,
 *   onSnapshot?: (snapshot: object) => void,
 *   probeAvailableKinds?: () => Set<string>|string[],
 *   loadRolesFn?: typeof loadRoles,
 *   syncRoleCatalogFn?: typeof syncRoleCatalogAsync,
 *   syncModelCatalogFn?: typeof syncModelCatalog,
 *   readRoutingRulesFn?: () => Promise<{ok: boolean, rules?: object[]}>,
 *   configPathsByKindFn?: typeof modelCatalogConfigPathsByKind,
 *   configFingerprintFn?: typeof configMtimeFingerprint,
 *   rolesFingerprintFn?: typeof rolesSkillsFingerprint,
 * }} input
 */
export function createRuntimeWatcher(input = {}) {
  const opts = input.opts ?? {};
  const env = input.env ?? opts.rawEnv ?? process.env;
  const home =
    typeof input.home === "string" && input.home !== ""
      ? input.home
      : typeof opts.home === "string" && opts.home !== ""
        ? opts.home
        : env.HOME || env.USERPROFILE || homedir();
  const stateDir =
    typeof input.stateDir === "string" && input.stateDir !== "" ? input.stateDir : null;
  const bins = input.bins ?? {};
  const log = typeof input.log === "function" ? input.log : () => {};
  const now = typeof input.now === "function" ? input.now : () => Date.now();
  const watchIntervalMs =
    Number.isFinite(Number(input.watchIntervalMs)) && Number(input.watchIntervalMs) >= 0
      ? Number(input.watchIntervalMs)
      : PLATFORM_WATCH_INTERVAL_MS;
  const debounceMs =
    Number.isFinite(Number(input.debounceMs)) && Number(input.debounceMs) >= 0
      ? Number(input.debounceMs)
      : PLATFORM_WATCH_DEBOUNCE_MS;
  let currentModelSyncMs =
    input.modelSyncMs !== undefined && input.modelSyncMs !== null && Number.isFinite(Number(input.modelSyncMs))
      ? Math.max(0, Number(input.modelSyncMs))
      : Math.max(0, Number(opts.modelSyncMs ?? DEFAULT_MODEL_SYNC_MS));
  const syncModels = input.syncModels !== false;
  const syncRoles = input.syncRoles !== false;
  const initialSync = input.initialSync !== false;
  const slowPathKinds = Array.isArray(input.slowPathKinds) && input.slowPathKinds.length > 0
    ? [...input.slowPathKinds]
    : [...LLM_MODEL_ACTOR_KINDS];
  const onInvalidateKind = typeof input.onInvalidateKind === "function" ? input.onInvalidateKind : null;
  const onSnapshot = typeof input.onSnapshot === "function" ? input.onSnapshot : null;

  const probeAvailableKinds =
    typeof input.probeAvailableKinds === "function"
      ? () => new Set([...input.probeAvailableKinds()])
      : () => availableKinds({ env, bins });
  const loadRolesFn = typeof input.loadRolesFn === "function" ? input.loadRolesFn : loadRoles;
  const syncRoleCatalogFn =
    typeof input.syncRoleCatalogFn === "function" ? input.syncRoleCatalogFn : syncRoleCatalogAsync;
  const syncModelCatalogFn =
    typeof input.syncModelCatalogFn === "function" ? input.syncModelCatalogFn : syncModelCatalog;
  const configPathsByKindFn =
    typeof input.configPathsByKindFn === "function"
      ? input.configPathsByKindFn
      : modelCatalogConfigPathsByKind;
  const configFingerprintFn =
    typeof input.configFingerprintFn === "function"
      ? input.configFingerprintFn
      : configMtimeFingerprint;
  const rolesFingerprintFn =
    typeof input.rolesFingerprintFn === "function"
      ? input.rolesFingerprintFn
      : rolesSkillsFingerprint;
  let stopped = false;
  let watchTimer = null;
  let slowPathTimer = null;
  const watchAbort = new AbortController();

  const readRoutingRulesFn =
    typeof input.readRoutingRulesFn === "function"
      ? input.readRoutingRulesFn
      : async () => {
          const res = await runCliAsync(opts, BOARD_ACTOR_ID, ["llm", "rules", "list"], {
            actorKind: SYSTEM_KIND,
            timeoutMs: MODEL_PROBE_TIMEOUT_MS,
            signal: watchAbort.signal,
          });
          if (res?.ok !== true) return { ok: false, rules: [] };
          return { ok: true, rules: Array.isArray(res.data?.rules) ? res.data.rules : [] };
        };

  // Per-kind local config stat baselines, debounce timers, and single-flight guards.
  const configPathsByKind = configPathsByKindFn(home);
  const configFingerprints = new Map();
  for (const kind of LLM_MODEL_ACTOR_KINDS) {
    const paths = Array.isArray(configPathsByKind?.[kind]) ? configPathsByKind[kind] : [];
    configFingerprints.set(kind, paths.length > 0 ? configFingerprintFn(paths) : null);
  }
  const debounceTimers = new Map();
  const inFlightKinds = new Map();
  const pendingKinds = new Map();

  // Platform & role baselines.
  let lastAvailableKinds = probeAvailableKinds();
  const readCurrentRoleSet = () =>
    loadRolesFn({
      home,
      primaryKind: opts.actorKind,
      kindOrder: opts.kindOrder,
      explicitDir: opts.rolesDir ?? null,
    });
  let lastRolesFingerprint = rolesFingerprintFn({
    home,
    primaryKind: opts.actorKind,
    kindOrder: opts.kindOrder,
    explicitDir: opts.rolesDir ?? null,
  });
  let lastRoles = [];
  try {
    lastRoles = readCurrentRoleSet().roles ?? [];
  } catch {
    lastRoles = [];
  }

  let roleSyncInFlight = null;
  let roleSyncPending = null;

  // Warm cached models per kind from `model-catalog.cache.json` when available.
  const modelsByKind = {};
  const lastModelSyncByKind = {};
  if (stateDir !== null) {
    const cached = readJsonFile(modelCatalogCacheFile(stateDir), null).value;
    if (cached && typeof cached === "object" && cached.kinds && typeof cached.kinds === "object") {
      for (const kind of LLM_MODEL_ACTOR_KINDS) {
        const entry = cached.kinds[kind];
        if (!entry || typeof entry !== "object") continue;
        if (Array.isArray(entry.models)) modelsByKind[kind] = entry.models;
        lastModelSyncByKind[kind] = {
          syncedAt: typeof entry.syncedAt === "string" ? entry.syncedAt : null,
          status: typeof entry.status === "string" ? entry.status : null,
          hash: typeof entry.hash === "string" ? entry.hash : null,
          modelCount: Array.isArray(entry.models) ? entry.models.length : 0,
        };
      }
    }
  }

  let lastPlatformChangeAt = null;
  let lastRoleSyncAt = null;
  let lastModelSyncAt = null;
  let unavailableRules = [];
  let lastWarnedRuleKeys = new Set();
  let rulesCheckInFlight = null;

  const isoNow = () => new Date(now()).toISOString();

  function buildSnapshot() {
    return {
      availableKinds: effectiveKindOrder(opts.actorKind, opts.kindOrder).filter((kind) =>
        lastAvailableKinds.has(kind),
      ),
      roleCount: lastRoles.length,
      roles: lastRoles.map((r) => String(r?.agent ?? r?.id ?? "")).filter(Boolean),
      modelSyncMs: currentModelSyncMs,
      lastPlatformChangeAt,
      lastRoleSyncAt,
      lastModelSyncAt,
      lastModelSyncByKind: { ...lastModelSyncByKind },
      unavailableRules: unavailableRules.map((item) => ({ ...item })),
    };
  }

  function publishSnapshot() {
    if (onSnapshot === null) return;
    try {
      onSnapshot(buildSnapshot());
    } catch {
      // Snapshot publishing is observational only.
    }
  }

  async function checkRoutingRules({ reason = "catalog_updated" } = {}) {
    if (stopped || opts.dryRun === true) return unavailableRules;
    if (rulesCheckInFlight !== null) return rulesCheckInFlight;
    const run = (async () => {
      try {
        const loaded = await readRoutingRulesFn();
        if (loaded?.ok !== true) return unavailableRules;
        const rules = Array.isArray(loaded.rules) ? loaded.rules : [];
        const hasCatalog = Object.keys(modelsByKind).length > 0;
        const nextUnavailable = findUnavailableRoutingRules({
          rules,
          modelsByKind: hasCatalog ? modelsByKind : null,
          availableKinds: lastAvailableKinds,
        });
        const nextKeys = new Set();
        for (const item of nextUnavailable) {
          const key = `${item.ruleId}|${item.targetActorKind}|${item.targetModel}|${item.reason}`;
          nextKeys.add(key);
          if (!lastWarnedRuleKeys.has(key)) {
            const label = item.ruleName !== "" ? `${item.ruleName} (${item.ruleId})` : item.ruleId;
            log(
              `llm routing: enabled rule ${label} targets unavailable model ` +
                `${item.targetActorKind}:${item.targetModel} (${item.reason}; trigger=${reason}) — rule preserved, dispatch will fail soft`,
              {
                level: "warn",
                event: "routing_rule_model_unavailable",
                ruleId: item.ruleId,
                ruleName: item.ruleName,
                targetActorKind: item.targetActorKind,
                targetModel: item.targetModel,
                reason: item.reason,
                trigger: reason,
              },
            );
          }
        }
        lastWarnedRuleKeys = nextKeys;
        unavailableRules = nextUnavailable;
        publishSnapshot();
        return unavailableRules;
      } catch (err) {
        log(
          `llm routing: rule availability check failed (${err instanceof Error ? err.message : String(err)})`,
          { level: "debug", event: "routing_rule_check_failed", trigger: reason },
        );
        return unavailableRules;
      } finally {
        rulesCheckInFlight = null;
      }
    })();
    rulesCheckInFlight = run;
    return run;
  }

  function mergePendingSync(existing, incoming) {
    if (!existing) return { ...incoming };
    return {
      reason: incoming.reason ?? existing.reason,
      invalidateOnStart: Boolean(existing.invalidateOnStart || incoming.invalidateOnStart),
      invalidateOnChange: Boolean(existing.invalidateOnChange || incoming.invalidateOnChange),
    };
  }

  /**
   * Single-flight model catalog probe + sync for one `actor_kind`.
   * Coalesces concurrent triggers for the same `kind` into at most one queued
   * follow-up run so probes never overlap or race on cache writes.
   */
  function triggerKindSync(
    kind,
    { reason = "manual", invalidateOnStart = false, invalidateOnChange = false } = {},
  ) {
    if (stopped || !LLM_MODEL_ACTOR_KINDS.includes(kind)) {
      return Promise.resolve({ ok: true, skipped: "stopped" });
    }
    if (inFlightKinds.has(kind)) {
      pendingKinds.set(
        kind,
        mergePendingSync(pendingKinds.get(kind), {
          reason,
          invalidateOnStart,
          invalidateOnChange,
        }),
      );
      return inFlightKinds.get(kind);
    }

    const task = (async () => {
      let invalidated = false;
      if (invalidateOnStart && onInvalidateKind !== null) {
        invalidated = true;
        try {
          await onInvalidateKind(kind, { reason });
        } catch (err) {
          log(
            `runtime watch: invalidateKind(${kind}) failed: ${err instanceof Error ? err.message : String(err)}`,
            { level: "warn", event: "pool_invalidate_failed", actorKind: kind, reason },
          );
        }
      }

      if (!syncModels || opts.dryRun === true) {
        publishSnapshot();
        return { ok: true, skipped: opts.dryRun === true ? "dry-run" : "sync-disabled", synced: 0, unchanged: 1, failed: 0 };
      }

      let res;
      try {
        res = await syncModelCatalogFn({
          opts,
          stateDir,
          home,
          env,
          bins,
          kinds: [kind],
          minIntervalMs: 0,
          now,
          log,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`model catalog: sync failed for ${kind} (${message})`, {
          level: "warn",
          event: "model_catalog_sync_failed",
          actorKind: kind,
          trigger: reason,
          error: message,
        });
        return { ok: false, synced: 0, unchanged: 0, failed: 1, error: message };
      }

      const kindRes = res?.results?.[kind] ?? null;
      if (kindRes !== null && Array.isArray(kindRes.models)) {
        modelsByKind[kind] = kindRes.models;
        lastModelSyncByKind[kind] = {
          syncedAt: kindRes.synced === true ? isoNow() : (lastModelSyncByKind[kind]?.syncedAt ?? null),
          status: kindRes.status ?? null,
          hash: kindRes.hash ?? null,
          modelCount: kindRes.models.length,
        };
      }
      if (Number(res?.synced ?? 0) > 0) {
        lastModelSyncAt = isoNow();
      }

      const changedKinds = Array.isArray(res?.changedKinds)
        ? res.changedKinds
        : Number(res?.synced ?? 0) > 0
          ? [kind]
          : [];
      log(
        `model catalog: ${kind} sync finished (trigger=${reason}, synced=${res?.synced ?? 0}, unchanged=${res?.unchanged ?? 0}, failed=${res?.failed ?? 0})`,
        {
          level: Number(res?.synced ?? 0) > 0 ? "info" : "debug",
          event: "model_catalog_synced",
          trigger: reason,
          kinds: [kind],
          synced: Number(res?.synced ?? 0),
          unchanged: Number(res?.unchanged ?? 0),
          failed: Number(res?.failed ?? 0),
          changedKinds,
        },
      );

      if (Number(res?.synced ?? 0) > 0 && invalidateOnChange && !invalidated && onInvalidateKind !== null) {
        try {
          await onInvalidateKind(kind, { reason: "model_catalog_changed" });
        } catch (err) {
          log(
            `runtime watch: invalidateKind(${kind}) failed: ${err instanceof Error ? err.message : String(err)}`,
            { level: "warn", event: "pool_invalidate_failed", actorKind: kind, reason: "model_catalog_changed" },
          );
        }
      }

      publishSnapshot();
      if (Number(res?.synced ?? 0) > 0) {
        await checkRoutingRules({ reason: `model_sync:${kind}` });
      }
      return res;
    })().finally(() => {
      inFlightKinds.delete(kind);
      if (!stopped && pendingKinds.has(kind)) {
        const nextOpts = pendingKinds.get(kind);
        pendingKinds.delete(kind);
        void triggerKindSync(kind, nextOpts);
      }
    });

    inFlightKinds.set(kind, task);
    return task;
  }

  function scheduleKindConfigChange(kind) {
    if (stopped) return;
    const prevTimer = debounceTimers.get(kind);
    if (prevTimer !== undefined) clearTimeout(prevTimer);
    const run = () => {
      debounceTimers.delete(kind);
      if (stopped) return;
      void triggerKindSync(kind, {
        reason: "llm_config_changed",
        invalidateOnStart: true,
        invalidateOnChange: false,
      });
    };
    if (debounceMs <= 0) {
      run();
      return;
    }
    const timer = setTimeout(run, debounceMs);
    timer.unref?.();
    debounceTimers.set(kind, timer);
  }

  function refreshRoles({ reason = "skills_changed", forceSync = true } = {}) {
    if (stopped) return Promise.resolve({ ok: true, skipped: "stopped" });
    if (roleSyncInFlight !== null) {
      roleSyncPending = { reason, forceSync: Boolean(roleSyncPending?.forceSync || forceSync) };
      return roleSyncInFlight;
    }

    const task = (async () => {
      let nextRoleSet;
      try {
        nextRoleSet = readCurrentRoleSet();
      } catch (err) {
        log(
          `roles: refresh failed (${err instanceof Error ? err.message : String(err)})`,
          { level: "warn", event: "role_catalog_refresh_failed", reason },
        );
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      const nextRoles = Array.isArray(nextRoleSet.roles) ? nextRoleSet.roles : [];
      const diff = diffRoleSets(lastRoles, nextRoles);
      lastRoles = nextRoles;

      let syncRes = { ok: true, skipped: "unchanged" };
      if (syncRoles && opts.dryRun !== true && (forceSync || diff.changed)) {
        syncRes = await syncRoleCatalogFn({ opts, roleSet: nextRoleSet, log });
        if (syncRes?.ok === true) lastRoleSyncAt = isoNow();
      }

      log(
        `roles: refreshed (${reason}; count=${nextRoles.length}, added=${diff.added.length}, removed=${diff.removed.length}, updated=${diff.updated.length})`,
        {
          level: "info",
          event: "role_catalog_changed",
          reason,
          added: diff.added,
          removed: diff.removed,
          updated: diff.updated,
          count: nextRoles.length,
          synced: syncRes?.ok === true && syncRes?.skipped === undefined,
        },
      );
      publishSnapshot();
      return { ok: true, roleSet: nextRoleSet, diff, syncRes };
    })().finally(() => {
      roleSyncInFlight = null;
      if (!stopped && roleSyncPending !== null) {
        const next = roleSyncPending;
        roleSyncPending = null;
        void refreshRoles(next);
      }
    });

    roleSyncInFlight = task;
    return task;
  }

  /**
   * One synchronous fast-path stat poll: checks per-kind LLM config files,
   * CLI availability (`availableKinds`), and Role Skills tree fingerprints.
   * Schedules debounced / async work without ever blocking the tick.
   */
  function pollOnce() {
    if (stopped) return { configChanged: [], platformChanged: false, rolesChanged: false };

    // 1. Per-kind local LLM config files (`claude`, `codex`, `pi`).
    const configChanged = [];
    for (const kind of LLM_MODEL_ACTOR_KINDS) {
      const paths = Array.isArray(configPathsByKind?.[kind]) ? configPathsByKind[kind] : [];
      if (paths.length === 0) continue;
      const nextFp = configFingerprintFn(paths);
      if (nextFp !== configFingerprints.get(kind)) {
        configFingerprints.set(kind, nextFp);
        configChanged.push(kind);
        scheduleKindConfigChange(kind);
      }
    }

    // 2. Agent CLI availability (`availableKinds`).
    let platformChanged = false;
    const nextAvailable = probeAvailableKinds();
    const added = [...nextAvailable].filter((kind) => !lastAvailableKinds.has(kind)).sort();
    const removed = [...lastAvailableKinds].filter((kind) => !nextAvailable.has(kind)).sort();
    if (added.length > 0 || removed.length > 0) {
      platformChanged = true;
      lastAvailableKinds = nextAvailable;
      lastPlatformChangeAt = isoNow();
      const availableSorted = [...nextAvailable].sort();
      log(
        `platforms: availability changed (added=[${added.join(",")}], removed=[${removed.join(",")}], available=[${availableSorted.join(",")}])`,
        {
          level: "info",
          event: "platform_availability_changed",
          added,
          removed,
          available: availableSorted,
          reason: "cli_poll",
        },
      );
      publishSnapshot();
      void refreshRoles({ reason: "platform_changed", forceSync: true });
      for (const kind of removed) {
        if (onInvalidateKind !== null) {
          void Promise.resolve(onInvalidateKind(kind, { reason: "platform_offline" })).catch(() => {});
        }
      }
      for (const kind of [...added, ...removed]) {
        void triggerKindSync(kind, {
          reason: added.includes(kind) ? "platform_online" : "platform_offline",
          invalidateOnStart: false,
          invalidateOnChange: false,
        });
      }
      void checkRoutingRules({ reason: "platform_changed" });
    }

    // 3. Role Skills directory fingerprint.
    let rolesChanged = false;
    const nextRolesFp = rolesFingerprintFn({
      home,
      primaryKind: opts.actorKind,
      kindOrder: opts.kindOrder,
      explicitDir: opts.rolesDir ?? null,
    });
    if (nextRolesFp !== lastRolesFingerprint) {
      rolesChanged = true;
      lastRolesFingerprint = nextRolesFp;
      void refreshRoles({ reason: "skills_changed", forceSync: true });
    }

    return { configChanged, platformChanged, rolesChanged, added, removed };
  }

  /**
   * Slow-path periodic fallback for configless/dynamic platforms (including
   * `antigravity`). Runs each kind through the single-flight coordinator so
   * unchanged hashes produce zero `taskctl llm models sync` writes.
   */
  async function runSlowPathProbe({ reason = "periodic_fallback", invalidateOnChange = true } = {}) {
    if (stopped || !syncModels || opts.dryRun === true) return [];
    return Promise.all(
      slowPathKinds.map((kind) =>
        triggerKindSync(kind, {
          reason,
          invalidateOnStart: false,
          invalidateOnChange,
        }),
      ),
    );
  }

  function armSlowPathTimer() {
    if (slowPathTimer !== null) {
      clearInterval(slowPathTimer);
      slowPathTimer = null;
    }
    if (stopped || !syncModels || opts.dryRun === true || currentModelSyncMs <= 0) return;
    const cadence = Math.max(50, currentModelSyncMs);
    slowPathTimer = setInterval(() => {
      if (stopped) return;
      void runSlowPathProbe({ reason: "periodic_fallback", invalidateOnChange: true });
    }, cadence);
    slowPathTimer.unref?.();
  }

  function rescheduleModelSync(nextMs) {
    const parsed = Number(nextMs);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    if (parsed === currentModelSyncMs) return;
    currentModelSyncMs = parsed;
    armSlowPathTimer();
    log(
      currentModelSyncMs > 0
        ? `model catalog: rescheduled slow-path fallback probe to ${currentModelSyncMs}ms`
        : "model catalog: disabled slow-path fallback probe (MEERKAT_TASKPANEL_MODEL_SYNC_MS=0)",
      {
        level: "info",
        event: "model_sync_rescheduled",
        modelSyncMs: currentModelSyncMs,
      },
    );
    publishSnapshot();
  }

  /**
   * Hook called from `config-reload.mjs`'s `onKindReload` callback whenever
   * `.env.<actor-kind>` hot-reloads routing or sync settings.
   */
  function onConfigReload({ changed = [] } = {}) {
    if (stopped) return;
    const list = Array.isArray(changed) ? changed : [];
    const roleConfigChanged =
      list.includes(LOOP_ENV.AGENT_KIND_ORDER) || list.includes(LOOP_ENV.ROLES_DIR);
    if (roleConfigChanged) {
      lastRolesFingerprint = rolesFingerprintFn({
        home,
        primaryKind: opts.actorKind,
        kindOrder: opts.kindOrder,
        explicitDir: opts.rolesDir ?? null,
      });
      void refreshRoles({ reason: "config_reloaded", forceSync: true });
    }
    if (list.includes(LOOP_ENV.MODEL_SYNC_MS)) {
      rescheduleModelSync(opts.modelSyncMs ?? DEFAULT_MODEL_SYNC_MS);
    }
  }

  function start() {
    if (stopped) return;
    publishSnapshot();
    if (watchIntervalMs > 0 && watchTimer === null) {
      watchTimer = setInterval(() => {
        if (stopped) return;
        try {
          pollOnce();
        } catch (err) {
          log(`runtime watch: poll failed: ${err instanceof Error ? err.message : String(err)}`, {
            level: "warn",
            event: "runtime_watch_poll_failed",
          });
        }
      }, watchIntervalMs);
      watchTimer.unref?.();
    }
    if (syncModels && opts.dryRun !== true) {
      if (initialSync) {
        void runSlowPathProbe({ reason: "startup", invalidateOnChange: false });
      }
      armSlowPathTimer();
    }
  }

  function stop() {
    stopped = true;
    watchAbort.abort();
    if (watchTimer !== null) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    if (slowPathTimer !== null) {
      clearInterval(slowPathTimer);
      slowPathTimer = null;
    }
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
    pendingKinds.clear();
    roleSyncPending = null;
  }

  async function drain(timeoutMs = 2_000) {
    const tasks = [
      ...inFlightKinds.values(),
      ...(roleSyncInFlight !== null ? [roleSyncInFlight] : []),
      ...(rulesCheckInFlight !== null ? [rulesCheckInFlight] : []),
    ];
    if (tasks.length === 0) return true;
    return drainInFlight(Promise.allSettled(tasks), timeoutMs);
  }

  return {
    start,
    stop,
    drain,
    pollOnce,
    refreshRoles,
    triggerKindSync,
    runSlowPathProbe,
    checkRoutingRules,
    rescheduleModelSync,
    onConfigReload,
    snapshot: buildSnapshot,
  };
}
