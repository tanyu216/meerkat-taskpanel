/**
 * Four-platform CLI available model discovery & idempotent sync (ADR 0055 §4.1).
 *
 * Probes installed loop CLIs asynchronously with a strict per-platform timeout
 * (`modelProbeTimeoutMs(kind)`: `MODEL_PROBE_TIMEOUT_MS = 5000ms` default,
 * `ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS = 20000ms` for `antigravity`), normalizes
 * and filters every model ID through `isValidModelId` (blocking leading-`-` CLI
 * argument injection), and publishes changes to the board exclusively via
 * `taskctl llm models sync --file -` with SHA-256 content-hash idempotency
 * (`<stateDir>/model-catalog.cache.json`).
 *
 * Platforms:
 *   - `codex`: JSON-RPC `initialize` → `model/list` (`codex app-server --listen stdio://`),
 *     falling back to `<home>/.codex/config.toml` (`config`).
 *   - `antigravity`: ACP `initialize` → `session/new` (`agy acp --stdio`) reading
 *     `models.availableModels[]` & `currentModelId`, falling back on timeout/offline
 *     to the previous cached snapshot marked `available=false`.
 *   - `pi`: `pi --list-models`, falling back to `<home>/.pi` / `<home>/.agents`
 *     settings/models config (`config`).
 *   - `claude`: `<home>/.claude/settings.json` default model (`config`) merged with
 *     official aliases (`opus`, `sonnet`, `haiku`, `opusplan`; `builtin`) and
 *     board-observed `claude-*` session models (`observed`).
 *
 * Node builtins only; speaks to the board only through `taskctl` (TS-10).
 */

import { spawn } from "node:child_process";

import { prepareSpawn } from "./kind-session.mjs";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { kindCommands } from "../foundation/actor-kinds.mjs";
import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_SOURCE,
} from "../foundation/board-vocabulary.mjs";
import { BOARD_ACTOR_ID, SYSTEM_KIND, UNKNOWN_VALUE } from "../foundation/constants.mjs";
import {
  ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS,
  CLAUDE_BUILTIN_MODELS,
  LLM_ROUTING_MAX_DISPLAY_NAME_CHARS,
  MODEL_PROBE_TIMEOUT_MS,
  isValidModelId,
  modelProbeTimeoutMs,
} from "../foundation/llm-routing.mjs";
import { STATE_FILES } from "../foundation/loop-state.mjs";

import { lineSplitter } from "./kind-session.mjs";
import { readJsonFile, writeJsonFile } from "./loop-store.mjs";
import { isKindAvailable } from "./platforms.mjs";
import { runCliAsync } from "./runtime.mjs";

export { ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS, MODEL_PROBE_TIMEOUT_MS, modelProbeTimeoutMs };

const CLIENT_INFO = Object.freeze({ name: "meerkat-taskpanel-loop", version: "1.0.0" });
const ACP_PROTOCOL_VERSION = 1;
const KIND_COMMANDS = kindCommands();

const SOURCE_PRIORITY = Object.freeze({
  [LLM_MODEL_SOURCE.CLI_PROBE]: 4,
  [LLM_MODEL_SOURCE.CONFIG]: 3,
  [LLM_MODEL_SOURCE.OBSERVED]: 2,
  [LLM_MODEL_SOURCE.BUILTIN]: 1,
});

/** Strip ANSI CSI escape codes from CLI output. */
function stripAnsi(text) {
  return String(text ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

/** Normalize and clamp a display name. */
function cleanDisplayName(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  return trimmed.length > LLM_ROUTING_MAX_DISPLAY_NAME_CHARS
    ? trimmed.slice(0, LLM_ROUTING_MAX_DISPLAY_NAME_CHARS)
    : trimmed;
}

/**
 * Deduplicate, sanitize (`isValidModelId`), and deterministically sort a
 * platform's model entries so content hashes are order-independent.
 *
 * @param {string} actorKind
 * @param {Array<object>} rawEntries
 * @returns {Array<{actor_kind: string, model_id: string, display_name: string, is_default: boolean, source: string, available: boolean}>}
 */
export function normalizeProbedModels(actorKind, rawEntries) {
  const byId = new Map();
  for (const raw of Array.isArray(rawEntries) ? rawEntries : []) {
    if (raw === null || typeof raw !== "object") continue;
    const rawId = raw.model_id ?? raw.modelId ?? raw.id ?? raw.model;
    if (typeof rawId !== "string") continue;
    const modelId = rawId.trim();
    if (!isValidModelId(modelId)) continue;

    const source = raw.source ?? LLM_MODEL_SOURCE.CLI_PROBE;
    const isDefault = raw.is_default === true || raw.isDefault === true || raw.is_default === 1;
    const available = raw.available !== false && raw.available !== 0;
    const displayName = cleanDisplayName(
      raw.display_name ?? raw.displayName ?? raw.name ?? raw.label,
      modelId,
    );

    const existing = byId.get(modelId);
    if (existing === undefined) {
      byId.set(modelId, {
        actor_kind: actorKind,
        model_id: modelId,
        display_name: displayName,
        is_default: isDefault,
        source,
        available,
      });
      continue;
    }

    const incomingRank = SOURCE_PRIORITY[source] ?? 0;
    const existingRank = SOURCE_PRIORITY[existing.source] ?? 0;
    if (incomingRank > existingRank) {
      existing.source = source;
      if (displayName !== modelId) existing.display_name = displayName;
    } else if (existing.display_name === modelId && displayName !== modelId) {
      existing.display_name = displayName;
    }
    if (isDefault) existing.is_default = true;
    if (available) existing.available = true;
  }

  return [...byId.values()].sort((a, b) => (a.model_id < b.model_id ? -1 : a.model_id > b.model_id ? 1 : 0));
}

/**
 * Deterministic SHA-256 content hash for one platform's normalized model list.
 *
 * @param {string} actorKind
 * @param {Array<object>} models
 * @returns {string}
 */
export function modelCatalogHash(actorKind, models) {
  const normalized = normalizeProbedModels(actorKind, models);
  return createHash("sha256")
    .update(JSON.stringify({ actor_kind: actorKind, models: normalized }))
    .digest("hex");
}

/** Safely read UTF-8 text from a local file, returning null on any failure. */
function readTextIfExists(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/** Safely read JSON from a local file, returning null on any failure. */
function readJsonIfExists(filePath) {
  const raw = readTextIfExists(filePath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Best-effort mtime fingerprint for local config files (for cheap freshness checks). */
function configMtimeFingerprint(paths) {
  const parts = [];
  for (const filePath of paths) {
    try {
      const st = statSync(filePath);
      parts.push(`${filePath}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${filePath}:absent`);
    }
  }
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

/**
 * Parse top-level `model = "..."` from `<home>/.codex/config.toml`.
 *
 * @param {string|null|undefined} tomlText
 * @returns {string|null}
 */
export function parseCodexConfigModel(tomlText) {
  if (typeof tomlText !== "string" || tomlText.trim() === "") return null;
  let inSection = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line === "") continue;
    if (line.startsWith("[")) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const match = /^model\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(line);
    if (match !== null) {
      const candidate = (match[1] ?? match[2] ?? "").trim();
      if (isValidModelId(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Parse `pi --list-models` stdout (JSON array/object, tabular lines, or plain model IDs).
 *
 * @param {string} stdout
 * @returns {Array<{model_id: string, display_name?: string, is_default?: boolean, source: string}>}
 */
export function parsePiListModelsOutput(stdout) {
  const cleaned = stripAnsi(stdout).trim();
  if (cleaned === "") return [];

  // 1. Structured JSON output (array or `{ models: [...] }` / `{ data: [...] }`).
  if (cleaned.startsWith("[") || cleaned.startsWith("{")) {
    try {
      const parsed = JSON.parse(cleaned);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : Array.isArray(parsed?.data)
            ? parsed.data
            : [];
      const entries = [];
      for (const item of list) {
        if (typeof item === "string") {
          if (isValidModelId(item.trim())) {
            entries.push({ model_id: item.trim(), source: LLM_MODEL_SOURCE.CLI_PROBE });
          }
          continue;
        }
        if (item !== null && typeof item === "object") {
          const id = String(item.model_id ?? item.modelId ?? item.id ?? item.model ?? "").trim();
          if (!isValidModelId(id)) continue;
          entries.push({
            model_id: id,
            display_name: item.display_name ?? item.displayName ?? item.name ?? id,
            is_default: item.is_default === true || item.isDefault === true || item.default === true,
            source: LLM_MODEL_SOURCE.CLI_PROBE,
          });
        }
      }
      if (entries.length > 0) return entries;
    } catch {
      // Not valid JSON; fall through to line parser.
    }
  }

  // 2. Tabular or line-oriented CLI output.
  // Typical `pi --list-models` prints a header (`provider  model  context  ...`) followed
  // by rows like `anthropic  claude-sonnet-4-6  200k ...` or `provider/model`.
  const HEADER_WORDS = new Set(["provider", "model", "models", "id", "name", "context", "max", "thinking", "images"]);
  const entries = [];
  let modelColIndex = -1;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || /^[-=─━]+$/.test(line)) continue;
    const isDefault = /\(default\)|\*$/.test(line);
    const stripped = line.replace(/\(default\)/gi, "").replace(/\*$/, "").trim();
    const cols = stripped.split(/\s{2,}|\t/).map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      const lowers = cols.map((c) => c.toLowerCase());
      if (HEADER_WORDS.has(lowers[0]) && HEADER_WORDS.has(lowers[1])) {
        const idx = lowers.findIndex((c) => c === "model" || c === "model_id" || c === "id");
        if (idx !== -1) modelColIndex = idx;
        continue;
      }
      const chosen = modelColIndex !== -1 ? cols[modelColIndex] : cols[1];
      if (
        typeof chosen === "string" &&
        !chosen.startsWith("-") &&
        isValidModelId(chosen) &&
        !HEADER_WORDS.has(chosen.toLowerCase())
      ) {
        entries.push({
          model_id: chosen,
          display_name: chosen,
          is_default: isDefault,
          source: LLM_MODEL_SOURCE.CLI_PROBE,
        });
      }
      continue;
    }
    const tokens = stripped.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    if (tokens.length === 1) {
      const candidate = tokens[0];
      if (!HEADER_WORDS.has(candidate.toLowerCase()) && isValidModelId(candidate)) {
        entries.push({ model_id: candidate, is_default: isDefault, source: LLM_MODEL_SOURCE.CLI_PROBE });
      }
    } else {
      const lowers = tokens.map((c) => c.toLowerCase());
      if (HEADER_WORDS.has(lowers[0]) && HEADER_WORDS.has(lowers[1])) {
        const idx = lowers.findIndex((c) => c === "model" || c === "model_id" || c === "id");
        if (idx !== -1) modelColIndex = idx;
        continue;
      }
      const chosen = modelColIndex !== -1 ? tokens[modelColIndex] : tokens[1];
      if (
        typeof chosen === "string" &&
        !chosen.startsWith("-") &&
        isValidModelId(chosen) &&
        !HEADER_WORDS.has(chosen.toLowerCase())
      ) {
        entries.push({ model_id: chosen, is_default: isDefault, source: LLM_MODEL_SOURCE.CLI_PROBE });
      }
    }
  }
  return entries;
}

/**
 * Parse fallback Pi model configuration from `<home>/.pi` or `<home>/.agents`.
 *
 * @param {string} home
 * @returns {Array<{model_id: string, display_name?: string, is_default?: boolean, source: string}>}
 */
export function readPiConfigModels(home) {
  const candidates = [
    join(home, ".pi", "agent", "settings.json"),
    join(home, ".pi", "settings.json"),
    join(home, ".pi", "agent", "models.json"),
    join(home, ".pi", "models.json"),
    join(home, ".agents", "settings.json"),
    join(home, ".agents", "pi.json"),
  ];
  const entries = [];
  for (const filePath of candidates) {
    const doc = readJsonIfExists(filePath);
    if (doc === null || typeof doc !== "object") continue;
    const defModel = doc.defaultModel ?? doc.default_model ?? doc.model;
    if (typeof defModel === "string" && isValidModelId(defModel.trim())) {
      entries.push({
        model_id: defModel.trim(),
        is_default: true,
        source: LLM_MODEL_SOURCE.CONFIG,
      });
    }
    if (Array.isArray(doc.models)) {
      for (const item of doc.models) {
        const id = typeof item === "string" ? item : item?.id ?? item?.model_id ?? item?.modelId;
        if (typeof id === "string" && isValidModelId(id.trim())) {
          entries.push({
            model_id: id.trim(),
            display_name: typeof item === "object" ? item?.name ?? item?.display_name : id.trim(),
            is_default: false,
            source: LLM_MODEL_SOURCE.CONFIG,
          });
        }
      }
    }
    if (doc.providers !== null && typeof doc.providers === "object" && !Array.isArray(doc.providers)) {
      for (const provider of Object.values(doc.providers)) {
        if (!Array.isArray(provider?.models)) continue;
        for (const item of provider.models) {
          const id = typeof item === "string" ? item : item?.id ?? item?.model_id ?? item?.modelId;
          if (typeof id === "string" && isValidModelId(id.trim())) {
            entries.push({
              model_id: id.trim(),
              display_name: typeof item === "object" ? item?.name ?? item?.display_name : id.trim(),
              is_default: false,
              source: LLM_MODEL_SOURCE.CONFIG,
            });
          }
        }
      }
    }
  }
  return entries;
}

/** Terminate a spawned child process forcefully and silently. */
function terminateChild(child) {
  if (child === null || child === undefined) return;
  try {
    child.stdin?.end();
  } catch {
    // Already closed.
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }, 200);
  killTimer.unref?.();
}

/**
 * Run a bounded one-shot JSON-RPC 2.0 session over stdio, executing `drive(rpc)`
 * within `timeoutMs` and always terminating the child before resolving.
 *
 * @param {{bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, spawnFn?: typeof spawn}} input
 * @param {(rpc: {request: (method: string, params?: object) => Promise<object>, notify: (method: string, params?: object) => void}) => Promise<T>} drive
 * @returns {Promise<{ok: true, value: T} | {ok: false, timedOut: boolean, error: string}>}
 * @template T
 */
async function runBoundedJsonRpc(input, drive) {
  const { bin, args, env, timeoutMs, spawnFn = spawn } = input;
  const bound = Math.max(10, Number(timeoutMs ?? MODEL_PROBE_TIMEOUT_MS));

  let child;
  try {
    const spec = spawnFn === spawn ? prepareSpawn(bin, args, { env }) : { command: bin, args, options: {} };
    child = spawnFn(spec.command, spec.args, { env, stdio: ["pipe", "pipe", "pipe"], ...spec.options });
  } catch (err) {
    return { ok: false, timedOut: false, error: err?.message ?? String(err) };
  }

  let settled = false;
  let timedOut = false;
  let nextId = 1;
  const pending = new Map();

  const rejectAll = (message) => {
    const err = new Error(message);
    for (const [, entry] of pending) entry.reject(err);
    pending.clear();
  };

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdin?.on("error", () => {});

  child.stdout?.on(
    "data",
    lineSplitter((line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = pending.get(msg.id);
        if (entry === undefined) return;
        pending.delete(msg.id);
        if (msg.error !== undefined && msg.error !== null) {
          entry.reject(new Error(String(msg.error.message ?? "json-rpc error")));
        } else {
          entry.resolve(msg.result ?? {});
        }
      }
    }),
  );

  child.on("error", (err) => {
    rejectAll(err?.message ?? "spawn error");
  });
  child.on("exit", (code, signal) => {
    rejectAll(`process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
  });

  const rpc = {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolveReq, rejectReq) => {
        pending.set(id, { resolve: resolveReq, reject: rejectReq });
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        } catch (err) {
          pending.delete(id);
          rejectReq(err);
        }
      });
    },
    notify(method, params) {
      const msg = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch {
        // Ignore write error on closing pipe.
      }
    },
  };

  return await new Promise((resolveProbe) => {
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectAll("probe finished");
      terminateChild(child);
      resolveProbe(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finish({ ok: false, timedOut: true, error: `probe timed out after ${bound}ms` });
    }, bound);
    timer.unref?.();

    Promise.resolve()
      .then(() => drive(rpc))
      .then((value) => finish({ ok: true, value }))
      .catch((err) =>
        finish({
          ok: false,
          timedOut,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
  });
}

/**
 * Run a bounded one-shot CLI process and collect stdout within `timeoutMs`.
 */
async function runBoundedCommand({ bin, args, env, timeoutMs, spawnFn = spawn }) {
  const bound = Math.max(10, Number(timeoutMs ?? MODEL_PROBE_TIMEOUT_MS));
  let child;
  try {
    const spec = spawnFn === spawn ? prepareSpawn(bin, args, { env }) : { command: bin, args, options: {} };
    child = spawnFn(spec.command, spec.args, { env, stdio: ["ignore", "pipe", "pipe"], ...spec.options });
  } catch (err) {
    return { ok: false, timedOut: false, stdout: "", error: err?.message ?? String(err) };
  }

  return await new Promise((resolveCmd) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveCmd(result);
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      finish({ ok: false, timedOut: false, stdout, error: err?.message ?? String(err) });
    });
    child.on("close", (code) => {
      if (code === 0) finish({ ok: true, timedOut: false, stdout, error: null });
      else finish({ ok: false, timedOut: false, stdout, error: stderr.trim() || `exit ${code}` });
    });

    const timer = setTimeout(() => {
      terminateChild(child);
      finish({ ok: false, timedOut: true, stdout, error: `probe timed out after ${bound}ms` });
    }, bound);
    timer.unref?.();
  });
}

/**
 * Probe `codex` available models via `codex app-server` JSON-RPC `model/list`,
 * falling back to `<home>/.codex/config.toml` (`source: config`).
 */
export async function probeCodexModels(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();
  const timeoutMs = Number(options.timeoutMs ?? MODEL_PROBE_TIMEOUT_MS);
  const bin = options.bin ?? KIND_COMMANDS.codex ?? "codex";
  const installed = options.installed ?? isKindAvailable("codex", { env, bins: { codex: bin } });

  const configFallback = (availableFlag, status, error = null) => {
    const configModel = parseCodexConfigModel(readTextIfExists(join(home, ".codex", "config.toml")));
    const models =
      configModel === null
        ? []
        : normalizeProbedModels("codex", [
            {
              model_id: configModel,
              display_name: configModel,
              is_default: true,
              source: LLM_MODEL_SOURCE.CONFIG,
              available: availableFlag,
            },
          ]);
    return {
      actor_kind: "codex",
      ok: models.length > 0,
      status,
      timedOut: status === "timeout",
      models,
      ...(error === null ? {} : { error }),
    };
  };

  if (!installed) {
    return configFallback(false, "not_installed");
  }

  const probe = await runBoundedJsonRpc(
    {
      bin,
      args: ["app-server", "--listen", "stdio://"],
      env,
      timeoutMs,
      spawnFn: options.spawn,
    },
    async (rpc) => {
      await rpc.request("initialize", {
        clientInfo: CLIENT_INFO,
        capabilities: { experimentalApi: true },
      });
      rpc.notify("initialized");
      const listed = await rpc.request("model/list", {});
      return listed;
    },
  );

  if (probe.ok) {
    const rawList = Array.isArray(probe.value)
      ? probe.value
      : Array.isArray(probe.value?.data)
        ? probe.value.data
        : Array.isArray(probe.value?.models)
          ? probe.value.models
          : [];
    const mapped = rawList.map((item) => {
      if (typeof item === "string") {
        return { model_id: item, source: LLM_MODEL_SOURCE.CLI_PROBE, available: true };
      }
      return {
        model_id: item?.id ?? item?.model ?? item?.model_id ?? item?.modelId,
        display_name: item?.displayName ?? item?.display_name ?? item?.name,
        is_default: item?.isDefault === true || item?.is_default === true || item?.default === true,
        source: LLM_MODEL_SOURCE.CLI_PROBE,
        available: item?.available !== false,
      };
    });
    const configModel = parseCodexConfigModel(readTextIfExists(join(home, ".codex", "config.toml")));
    if (configModel !== null) {
      mapped.push({
        model_id: configModel,
        display_name: configModel,
        is_default: true,
        source: LLM_MODEL_SOURCE.CONFIG,
        available: true,
      });
    }
    const models = normalizeProbedModels("codex", mapped);
    if (models.length > 0) {
      return { actor_kind: "codex", ok: true, status: "probed", timedOut: false, models };
    }
  }

  return configFallback(true, probe.timedOut ? "timeout" : "fallback", probe.ok ? null : probe.error);
}

/**
 * Probe `antigravity` available models via `agy acp --stdio` `session/new`
 * (`models.availableModels[]` & `currentModelId`).
 * On offline / not-logged-in / timeout, retains previous snapshot with `available: false`.
 */
export async function probeAntigravityModels(options = {}) {
  const env = options.env ?? process.env;
  const timeoutMs = Number(options.timeoutMs ?? ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS);
  const bin = options.bin ?? KIND_COMMANDS.antigravity ?? "agy";
  const installed =
    options.installed ?? isKindAvailable("antigravity", { env, bins: { antigravity: bin } });
  const previousModels = Array.isArray(options.previousModels) ? options.previousModels : [];

  const offlineFallback = (status, error = null) => {
    const models = normalizeProbedModels(
      "antigravity",
      previousModels.map((entry) => ({ ...entry, available: false })),
    );
    return {
      actor_kind: "antigravity",
      ok: false,
      status,
      timedOut: status === "timeout",
      models,
      ...(error === null ? {} : { error }),
    };
  };

  if (!installed) {
    return offlineFallback("not_installed");
  }

  const probe = await runBoundedJsonRpc(
    {
      bin,
      args: ["acp", "--stdio"],
      env,
      timeoutMs,
      spawnFn: options.spawn,
    },
    async (rpc) => {
      await rpc.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientInfo: CLIENT_INFO,
        clientCapabilities: {},
      });
      const created = await rpc.request("session/new", {
        cwd: options.cwd ?? tmpdir(),
        mcpServers: [],
      });
      const sid = created?.sessionId ?? created?.session_id ?? null;
      if (typeof sid === "string" && sid !== "") {
        void rpc.request("session/close", { sessionId: sid }).catch(() => {});
      }
      return created;
    },
  );

  if (probe.ok) {
    const modelsBox = probe.value?.models ?? {};
    const currentId =
      typeof modelsBox?.currentModelId === "string"
        ? modelsBox.currentModelId.trim()
        : typeof modelsBox?.current_model_id === "string"
          ? modelsBox.current_model_id.trim()
          : null;
    const rawList = Array.isArray(modelsBox?.availableModels)
      ? modelsBox.availableModels
      : Array.isArray(modelsBox?.available_models)
        ? modelsBox.available_models
        : [];
    const mapped = rawList.map((item) => {
      if (typeof item === "string") {
        return {
          model_id: item,
          is_default: currentId !== null && item.trim() === currentId,
          source: LLM_MODEL_SOURCE.CLI_PROBE,
          available: true,
        };
      }
      const id = String(item?.modelId ?? item?.model_id ?? item?.id ?? "").trim();
      return {
        model_id: id,
        display_name: item?.name ?? item?.displayName ?? item?.display_name ?? id,
        is_default:
          item?.isDefault === true ||
          item?.is_default === true ||
          (currentId !== null && id === currentId),
        source: LLM_MODEL_SOURCE.CLI_PROBE,
        available: item?.available !== false,
      };
    });
    if (currentId !== null && isValidModelId(currentId)) {
      mapped.push({
        model_id: currentId,
        display_name: currentId,
        is_default: true,
        source: LLM_MODEL_SOURCE.CLI_PROBE,
        available: true,
      });
    }
    const models = normalizeProbedModels("antigravity", mapped);
    if (models.length > 0) {
      return { actor_kind: "antigravity", ok: true, status: "probed", timedOut: false, models };
    }
  }

  return offlineFallback(probe.timedOut ? "timeout" : "offline", probe.ok ? null : probe.error);
}

/**
 * Probe `pi` available models via `pi --list-models`, falling back to
 * `<home>/.pi` / `<home>/.agents` local config (`source: config`).
 */
export async function probePiModels(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();
  const timeoutMs = Number(options.timeoutMs ?? MODEL_PROBE_TIMEOUT_MS);
  const bin = options.bin ?? KIND_COMMANDS.pi ?? "pi";
  const installed = options.installed ?? isKindAvailable("pi", { env, bins: { pi: bin } });

  const configFallback = (availableFlag, status, error = null) => {
    const models = normalizeProbedModels(
      "pi",
      readPiConfigModels(home).map((entry) => ({ ...entry, available: availableFlag })),
    );
    return {
      actor_kind: "pi",
      ok: models.length > 0,
      status,
      timedOut: status === "timeout",
      models,
      ...(error === null ? {} : { error }),
    };
  };

  if (!installed) {
    return configFallback(false, "not_installed");
  }

  const cmd = await runBoundedCommand({
    bin,
    args: ["--list-models"],
    env,
    timeoutMs,
    spawnFn: options.spawn,
  });

  if (cmd.ok) {
    const parsed = parsePiListModelsOutput(cmd.stdout).map((entry) => ({
      ...entry,
      available: true,
    }));
    const fromConfig = readPiConfigModels(home).map((entry) => ({ ...entry, available: true }));
    const models = normalizeProbedModels("pi", [...parsed, ...fromConfig]);
    if (models.length > 0) {
      return { actor_kind: "pi", ok: true, status: "probed", timedOut: false, models };
    }
  }

  return configFallback(true, cmd.timedOut ? "timeout" : "fallback", cmd.ok ? null : cmd.error);
}

/**
 * Probe `claude` models from `<home>/.claude/settings.json` (`config`),
 * official stable aliases (`opus`, `sonnet`, `haiku`, `opusplan`; `builtin`),
 * and observed `claude-*` session models (`observed`).
 */
export async function probeClaudeModels(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();
  const bin = options.bin ?? KIND_COMMANDS.claude ?? "claude";
  const installed = options.installed ?? isKindAvailable("claude", { env, bins: { claude: bin } });

  const entries = [];

  // 1. Local settings.json default model (`config`)
  const settings = readJsonIfExists(join(home, ".claude", "settings.json"));
  const configuredModel = typeof settings?.model === "string" ? settings.model.trim() : "";
  if (configuredModel !== "" && isValidModelId(configuredModel)) {
    entries.push({
      model_id: configuredModel,
      display_name: configuredModel,
      is_default: true,
      source: LLM_MODEL_SOURCE.CONFIG,
      available: installed,
    });
  }

  // 2. Observed `claude-*` models from board sessions (`observed`)
  let observed = Array.isArray(options.observedModels) ? options.observedModels : null;
  if (observed === null && typeof options.readObservedModels === "function") {
    try {
      observed = await options.readObservedModels();
    } catch {
      observed = [];
    }
  }
  for (const rawId of Array.isArray(observed) ? observed : []) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id.startsWith("claude-") || !isValidModelId(id)) continue;
    entries.push({
      model_id: id,
      display_name: id,
      is_default: false,
      source: LLM_MODEL_SOURCE.OBSERVED,
      available: installed,
    });
  }

  // 3. Official stable aliases (`builtin`)
  for (const alias of CLAUDE_BUILTIN_MODELS) {
    entries.push({
      ...alias,
      is_default: false,
      available: installed,
    });
  }

  const models = normalizeProbedModels("claude", entries);
  return {
    actor_kind: "claude",
    ok: installed,
    status: installed ? "probed" : "not_installed",
    timedOut: false,
    models,
  };
}

/**
 * Probe one platform's available models with a strict hard timeout.
 *
 * @param {"claude"|"codex"|"pi"|"antigravity"} kind
 * @param {object} [options]
 */
export async function probeKindModels(kind, options = {}) {
  switch (kind) {
    case "codex":
      return probeCodexModels(options);
    case "antigravity":
      return probeAntigravityModels(options);
    case "pi":
      return probePiModels(options);
    case "claude":
      return probeClaudeModels(options);
    default:
      return {
        actor_kind: String(kind),
        ok: false,
        status: "unsupported",
        timedOut: false,
        models: [],
      };
  }
}

/**
 * Read observed `claude-*` models from the board via `taskctl session list`.
 * Best-effort; returns `[]` on any failure.
 */
async function readObservedClaudeModels(opts, runAsync, timeoutMs) {
  if (opts === undefined || opts === null || opts.dryRun === true) return [];
  const res = await runAsync(
    opts,
    BOARD_ACTOR_ID,
    ["session", "list", "--owner-kind", "claude", "--limit", "200"],
    { actorKind: SYSTEM_KIND, timeoutMs },
  );
  if (res?.ok !== true) return [];
  const sessions = Array.isArray(res.data?.sessions) ? res.data.sessions : [];
  const found = new Set();
  const collect = (raw) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (trimmed.startsWith("claude-")) found.add(trimmed);
  };
  for (const session of sessions) {
    // Wire shape (`sessionToWire`): runtime-observed models live under `session.telemetry`.
    collect(session?.telemetry?.model);
    if (Array.isArray(session?.telemetry?.models)) {
      for (const model of session.telemetry.models) collect(model);
    }
    // Keep top-level fallback for compatibility with flat session fixtures.
    collect(session?.model);
    if (Array.isArray(session?.models)) {
      for (const model of session.models) collect(model);
    }
  }
  return [...found];
}

/** Path to the supervisor's model catalog sync cache file. */
export function modelCatalogCacheFile(stateDir) {
  return join(String(stateDir), STATE_FILES.modelCatalogCache);
}

/**
 * Probe all four platforms (or a specified subset) concurrently and sync only
 * changed catalogs via `taskctl llm models sync --kind <kind> --file -`.
 *
 * Content-hash idempotent: when a platform's normalized model list hash matches
 * the cached last-synced hash, `taskctl llm models sync` is skipped completely.
 *
 * @param {{
 *   opts?: object,
 *   stateDir?: string|null,
 *   kinds?: readonly string[],
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 *   bins?: Record<string, string>,
 *   installed?: Record<string, boolean>,
 *   timeoutMs?: number,
 *   minIntervalMs?: number,
 *   now?: () => number,
 *   spawn?: typeof spawn,
 *   runAsync?: typeof runCliAsync,
 *   observedClaudeModels?: string[],
 *   log?: (line: string, meta?: object) => void,
 * }} [input]
 */
export async function syncModelCatalog(input = {}) {
  const opts = input.opts ?? {};
  const env = input.env ?? process.env;
  const home = input.home ?? (typeof opts.home === "string" && opts.home !== "" ? opts.home : env.HOME ?? homedir());
  const explicitTimeoutMs =
    input.timeoutMs !== undefined && input.timeoutMs !== null ? Number(input.timeoutMs) : null;
  const resolveKindTimeoutMs = (kind) =>
    explicitTimeoutMs !== null ? explicitTimeoutMs : modelProbeTimeoutMs(kind);
  const cliTimeoutMs = explicitTimeoutMs ?? MODEL_PROBE_TIMEOUT_MS;
  const kinds = Array.isArray(input.kinds) ? input.kinds : LLM_MODEL_ACTOR_KINDS;
  const runAsync = typeof input.runAsync === "function" ? input.runAsync : runCliAsync;
  const log = typeof input.log === "function" ? input.log : () => {};
  const now = typeof input.now === "function" ? input.now : () => Date.now();
  const stateDir = typeof input.stateDir === "string" && input.stateDir !== "" ? input.stateDir : null;
  const cachePath = stateDir !== null ? modelCatalogCacheFile(stateDir) : null;

  const cache = cachePath !== null
    ? readJsonFile(cachePath, { version: 1, kinds: {} }).value
    : { version: 1, kinds: {} };
  if (cache.kinds === null || typeof cache.kinds !== "object") cache.kinds = {};

  const minIntervalMs = Number(input.minIntervalMs ?? 0);
  const nowMs = now();
  const configFingerprint = configMtimeFingerprint([
    join(home, ".claude", "settings.json"),
    join(home, ".codex", "config.toml"),
    join(home, ".pi", "agent", "settings.json"),
    join(home, ".pi", "settings.json"),
    join(home, ".agents", "settings.json"),
  ]);

  if (
    minIntervalMs > 0 &&
    typeof cache.lastProbeAtMs === "number" &&
    nowMs - cache.lastProbeAtMs < minIntervalMs &&
    cache.configFingerprint === configFingerprint
  ) {
    return {
      ok: true,
      skipped: "cooldown",
      synced: 0,
      unchanged: kinds.length,
      failed: 0,
      results: {},
    };
  }

  const probeTasks = kinds.map(async (kind) => {
    const prevEntry = cache.kinds[kind] ?? null;
    const bin = input.bins?.[kind];
    const installedOverride = input.installed?.[kind];
    const kindTimeoutMs = resolveKindTimeoutMs(kind);
    const probed = await probeKindModels(kind, {
      env,
      home,
      timeoutMs: kindTimeoutMs,
      ...(bin === undefined ? {} : { bin }),
      ...(installedOverride === undefined ? {} : { installed: installedOverride }),
      ...(input.spawn === undefined ? {} : { spawn: input.spawn }),
      previousModels: Array.isArray(prevEntry?.models) ? prevEntry.models : [],
      ...(kind === "claude"
        ? {
            observedModels: input.observedClaudeModels,
            readObservedModels: () => readObservedClaudeModels(opts, runAsync, kindTimeoutMs),
          }
        : {}),
    });
    return { kind, probed, prevEntry };
  });

  const settled = await Promise.allSettled(probeTasks);
  const results = {};
  let synced = 0;
  let unchanged = 0;
  let failed = 0;
  let cacheDirty = false;

  for (const item of settled) {
    if (item.status !== "fulfilled") {
      failed += 1;
      const errMsg = item.reason instanceof Error ? item.reason.message : String(item.reason ?? UNKNOWN_VALUE);
      log(`model catalog: probe failed (${errMsg})`, { level: "warn" });
      continue;
    }
    const { kind, probed, prevEntry } = item.value;
    if (probed.status !== "probed" && probed.status !== "not_installed") {
      const detail = probed.error ? `: ${probed.error}` : "";
      log(`model catalog: probe failed for ${kind} (status=${probed.status}${detail})`, {
        level: "warn",
      });
    }
    const hash = modelCatalogHash(kind, probed.models);

    if (prevEntry?.hash === hash) {
      unchanged += 1;
      results[kind] = {
        ...probed,
        hash,
        synced: false,
        skipped: "unchanged",
      };
      continue;
    }

    if (opts.dryRun === true) {
      results[kind] = {
        ...probed,
        hash,
        synced: false,
        skipped: "dry-run",
      };
      continue;
    }

    const payload = JSON.stringify({
      actor_kind: kind,
      models: probed.models,
    });
    const cliResult = await runAsync(
      opts,
      BOARD_ACTOR_ID,
      ["llm", "models", "sync", "--kind", kind, "--file", "-"],
      { input: payload, actorKind: SYSTEM_KIND, timeoutMs: cliTimeoutMs },
    );

    if (cliResult?.ok === true) {
      synced += 1;
      cache.kinds[kind] = {
        hash,
        models: probed.models,
        syncedAt: new Date(now()).toISOString(),
        status: probed.status,
      };
      cacheDirty = true;
      results[kind] = {
        ...probed,
        hash,
        synced: true,
        changed: cliResult.data?.changed ?? true,
      };
    } else {
      failed += 1;
      const errMsg = cliResult?.error ?? UNKNOWN_VALUE;
      log(`model catalog: sync failed for ${kind} (${errMsg})`, { level: "warn" });
      results[kind] = {
        ...probed,
        hash,
        synced: false,
        error: errMsg,
      };
    }
  }

  if (cachePath !== null && (cacheDirty || minIntervalMs > 0)) {
    cache.lastProbeAtMs = nowMs;
    cache.configFingerprint = configFingerprint;
    writeJsonFile(cachePath, cache);
  }

  return {
    ok: failed === 0,
    synced,
    unchanged,
    failed,
    results,
  };
}
