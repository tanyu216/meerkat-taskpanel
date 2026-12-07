/**
 * Antigravity's resident session adapter (`agy acp`).
 *
 * One `agy acp --stdio --dangerously-skip-permissions` process serves the
 * sessions of **one lane identity**: `session/new` carries no per-session env,
 * so the lane's `TASKCTL_AGENT` lives in the ACP server process's env and the
 * pool spawns one server per distinct agent (TP-0567). Each conversation is an
 * ACP session (`session/new`, or `session/resume` / `session/load` with the
 * stored session id), and a turn is `session/prompt` (streaming `session/update`
 * notifications until the `session/prompt` response settles).
 *
 * The protocol is Agent Client Protocol (ACP) JSON-RPC 2.0 over LF-delimited
 * stdio. Role skills and card system prompts are appended at session open via
 * `_meta.antigravity.systemPrompt.append`.
 *
 * Verified against Antigravity CLI (`agy`) 1.5.23 (`agy acp --stdio`).
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import { ROLE_LANE } from "../../foundation/board-vocabulary.mjs";
import { AGENT_ENV } from "../../foundation/constants.mjs";

import { lineSplitter, writeJsonLine } from "../kind-session.mjs";
import { isSkillDocumentPath, skillDocumentPathsInCommand } from "../skill-catalog.mjs";

const CLIENT_INFO = Object.freeze({ name: "meerkat-taskpanel-loop", version: "1.0.0" });
const ACP_PROTOCOL_VERSION = 1;
const JSONRPC_METHOD_NOT_FOUND = -32601;

/**
 * The argv for the Antigravity ACP server process.
 *
 * A supervisor turn is unattended and runs with permissions auto-approved.
 * Antigravity ACP carries no per-role tool deny flag, so the director/reviewer
 * read-only rule stays with the role prompt (same posture as Codex).
 *
 * @returns {string[]}
 */
export function acpServerArgs() {
  return ["acp", "--stdio", "--dangerously-skip-permissions"];
}

/**
 * The resident role skill + card system prompt for `_meta.antigravity.systemPrompt.append`.
 *
 * Passing the entry file at session open makes the role permanent for the
 * conversation; the directory note keeps relative `references/...` paths
 * resolvable from the card's cwd.
 *
 * @param {string|null|undefined} skillPath
 * @param {string|null|undefined} [systemPrompt]
 * @returns {string|null}
 */
export function skillSystemPrompt(skillPath, systemPrompt) {
  const parts = [];
  if (typeof skillPath === "string" && skillPath !== "") {
    try {
      const body = readFileSync(skillPath, "utf8");
      parts.push(
        `Skill directory: ${dirname(skillPath)}.\n` +
          "Relative paths in this skill resolve against that directory.\n\n" +
          body,
      );
    } catch {
      // A missing skill file contributes nothing; the system prompt still does.
    }
  }
  if (typeof systemPrompt === "string" && systemPrompt !== "") {
    parts.push(systemPrompt);
  }
  return parts.length === 0 ? null : parts.join("\n\n");
}

/**
 * `session/new` params for one fresh ACP session.
 *
 * @param {{cwd: string, systemPrompt?: string|null, mcpServers?: object[]}} input
 */
export function sessionNewParams(input) {
  const params = {
    cwd: input.cwd,
    mcpServers: Array.isArray(input.mcpServers) ? input.mcpServers : [],
  };
  if (typeof input.systemPrompt === "string" && input.systemPrompt !== "") {
    params._meta = { antigravity: { systemPrompt: { append: input.systemPrompt } } };
  }
  return params;
}

/**
 * `session/resume` / `session/load` params for one stored ACP session.
 *
 * @param {{sessionId: string, cwd: string, systemPrompt?: string|null, mcpServers?: object[]}} input
 */
export function sessionResumeParams(input) {
  const params = {
    sessionId: String(input.sessionId),
    cwd: input.cwd,
    mcpServers: Array.isArray(input.mcpServers) ? input.mcpServers : [],
  };
  if (typeof input.systemPrompt === "string" && input.systemPrompt !== "") {
    params._meta = { antigravity: { systemPrompt: { append: input.systemPrompt } } };
  }
  return params;
}

/**
 * `session/prompt` params. The user input is one text content block.
 *
 * @param {{sessionId: string, prompt: string}} input
 */
export function promptParams(input) {
  return {
    sessionId: String(input.sessionId),
    prompt: [{ type: "text", text: String(input.prompt) }],
  };
}

/**
 * Auto-approve an ACP `session/request_permission` request so an unattended
 * supervisor turn never stalls on a prompt.
 *
 * @param {object|null|undefined} params
 * @returns {{outcome: {outcome: "selected", optionId: string}|{outcome: "cancelled"}}}
 */
export function permissionReply(params) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const preferred =
    options.find((opt) => opt?.kind === "allow_always" && typeof opt.optionId === "string") ??
    options.find((opt) => opt?.kind === "allow_once" && typeof opt.optionId === "string") ??
    options.find((opt) => typeof opt?.optionId === "string" && /allow/i.test(opt.optionId));
  if (preferred !== undefined) {
    return { outcome: { outcome: "selected", optionId: preferred.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

/** A reported token counter, or null when the runtime did not report it. */
function countOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Normalize an ACP usage payload into the pool's four token counters + cost.
 *
 * @param {object|null|undefined} payload
 * @returns {{tokens: {input: number|null, output: number|null, cacheRead: number|null, cacheWrite: number|null}, costUsd: number|null}|null}
 */
export function usageFromPayload(payload) {
  if (payload === null || typeof payload !== "object") return null;
  const tokens = {
    input: countOrNull(payload.inputTokens ?? payload.input_tokens),
    output: countOrNull(payload.outputTokens ?? payload.output_tokens),
    cacheRead: countOrNull(
      payload.cachedReadTokens ??
        payload.cacheReadInputTokens ??
        payload.cached_read_tokens ??
        payload.cache_read_input_tokens,
    ),
    cacheWrite: countOrNull(
      payload.cachedWriteTokens ??
        payload.cacheWriteInputTokens ??
        payload.cached_write_tokens ??
        payload.cache_write_input_tokens,
    ),
  };
  if (Object.values(tokens).every((value) => value === null)) return null;
  const rawCost = payload.cost?.amount ?? payload.costUsd ?? payload.cost_usd;
  const costUsd = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
  return { tokens, costUsd };
}

/** Extract plain text from an ACP content field (block, array of blocks, or string). */
function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
  }
  if (content !== null && typeof content === "object" && content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  return "";
}

/** Extract a non-empty model id from a session response or update. */
function modelFromPayload(payload) {
  const candidate =
    payload?.models?.currentModelId ??
    payload?.models?.current_model_id ??
    payload?.model ??
    payload?.modelId ??
    null;
  return typeof candidate === "string" && candidate.trim() !== "" ? candidate.trim() : null;
}

/** Answer a server-to-client JSON-RPC request so the ACP server never hangs. */
function serverReply(method, params) {
  if (method === "session/request_permission") return permissionReply(params);
  return {};
}

class AntigravitySession {
  /**
   * @param {{pool: object, opts: object, cwd: string, sessionId?: string|null,
   *   role?: string, skillPath?: string|null, systemPrompt?: string|null}} input
   */
  constructor(input) {
    this.pool = input.pool;
    this.opts = input.opts;
    this.cwd = input.cwd;
    this.role = input.role ?? ROLE_LANE.WORKER;
    this.sessionId = input.sessionId ?? null;
    this.resumeId = input.sessionId ?? null;
    this.resumeMismatch = false;
    this.model = null;
    this.closed = false;
    this.current = null;
    this.text = "";
    this.pendingTools = new Map();
    this.systemPrompt = skillSystemPrompt(input.skillPath ?? null, input.systemPrompt ?? null);
    this.ready = this.open(input.sessionId ?? null);
  }

  get pid() {
    return this.pool.pid ?? null;
  }

  async open(resumeId) {
    try {
      let result;
      if (resumeId === null) {
        result = await this.pool.request(
          "session/new",
          sessionNewParams({ cwd: this.cwd, systemPrompt: this.systemPrompt }),
        );
      } else {
        const params = sessionResumeParams({
          sessionId: resumeId,
          cwd: this.cwd,
          systemPrompt: this.systemPrompt,
        });
        try {
          result = await this.pool.request("session/resume", params);
        } catch (err) {
          if (err?.code === JSONRPC_METHOD_NOT_FOUND || /method not found/i.test(String(err?.message ?? ""))) {
            result = await this.pool.request("session/load", params);
          } else {
            throw err;
          }
        }
      }
      const id = String(result?.sessionId ?? result?.session_id ?? resumeId ?? "");
      this.sessionId = id;
      if (resumeId !== null && id !== resumeId) {
        this.resumeMismatch = true;
        this.closed = true;
        return { ok: false, error: `resumed session id mismatch (${id} != ${resumeId})` };
      }
      this.model = modelFromPayload(result);
      const runtimeVersion = this.pool.runtimeVersion;
      this.pool.onEvent?.({
        type: "init",
        sessionId: this.sessionId,
        cwd: this.cwd,
        ...(this.model === null ? {} : { model: this.model }),
        ...(runtimeVersion === null ? {} : { runtimeVersion }),
      });
      return { ok: true };
    } catch (err) {
      this.closed = true;
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** @param {object} params */
  handleUpdate(params) {
    const update = params?.update !== null && typeof params?.update === "object" ? params.update : params ?? {};
    const kind = String(update.sessionUpdate ?? update.type ?? "");

    if (kind === "agent_message_chunk" || kind === "agent_message") {
      const chunk = contentText(update.content);
      if (chunk !== "") {
        this.text += chunk;
        this.pool.onEvent?.({
          type: "assistant",
          sessionId: this.sessionId,
          text: chunk.slice(0, 500),
        });
      }
      return;
    }

    if (kind === "tool_call") {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : null;
      if (id !== null) {
        this.pendingTools.set(id, {
          toolName: String(update.toolName ?? update.title ?? ""),
          kind: String(update.kind ?? ""),
          rawInput: update.rawInput !== null && typeof update.rawInput === "object" ? update.rawInput : {},
        });
        if (update.status === "completed") this.noteCompletedTool(id, update);
      }
      return;
    }

    if (kind === "tool_call_update") {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : null;
      if (id === null) return;
      const existing = this.pendingTools.get(id) ?? { toolName: "", kind: "", rawInput: {} };
      const merged = {
        toolName: String(update.toolName ?? update.title ?? existing.toolName),
        kind: String(update.kind ?? existing.kind),
        rawInput:
          update.rawInput !== null && typeof update.rawInput === "object"
            ? { ...existing.rawInput, ...update.rawInput }
            : existing.rawInput,
      };
      this.pendingTools.set(id, merged);
      if (update.status === "completed") {
        this.noteCompletedTool(id, update);
      } else if (update.status === "failed" || update.status === "cancelled") {
        this.pendingTools.delete(id);
      }
      return;
    }

    const model = modelFromPayload(update);
    if (model !== null && model !== this.model) {
      this.model = model;
      this.pool.onEvent?.({ type: "model", sessionId: this.sessionId, model });
    }

    if (kind === "usage_update" || update.usage !== undefined) {
      this.emitUsage(update.usage ?? update);
    }
  }

  /** @param {object|null|undefined} payload */
  emitUsage(payload) {
    const usage = usageFromPayload(payload);
    if (usage === null) return;
    const runtimeVersion = this.pool.runtimeVersion;
    this.pool.onEvent?.({
      type: "usage",
      sessionId: this.sessionId,
      ...(this.model === null ? {} : { models: [this.model] }),
      tokens: usage.tokens,
      costUsd: usage.costUsd,
      cumulative: true,
      tokenSource: "runtime-report",
      ...(runtimeVersion === null ? {} : { runtimeVersion }),
    });
  }

  /**
   * Inspect a completed ACP tool call for structured `SKILL.md` read evidence (TP-0419).
   *
   * @param {string} id
   * @param {object} update
   */
  noteCompletedTool(id, update) {
    const entry = this.pendingTools.get(id);
    this.pendingTools.delete(id);
    if (entry === undefined) return;
    if (update?.isError === true) return;
    const rawInput = entry.rawInput ?? {};
    const toolName = String(entry.toolName ?? "").toLowerCase();
    const kind = String(entry.kind ?? "").toLowerCase();

    if (kind === "read" || /^(?:read_file|view_file|read)$/.test(toolName)) {
      const rawPath = rawInput.path ?? rawInput.file_path ?? rawInput.AbsolutePath ?? rawInput.Path;
      if (!isSkillDocumentPath(rawPath)) return;
      const partial =
        rawInput.offset !== undefined ||
        rawInput.limit !== undefined ||
        rawInput.StartLine !== undefined ||
        rawInput.EndLine !== undefined;
      this.pool.onEvent?.({
        type: "skill",
        sessionId: this.sessionId,
        source: "file-read",
        path: isAbsolute(rawPath) ? rawPath : resolve(this.cwd, rawPath),
        ...(partial ? { partial: true } : {}),
        via: "main",
      });
      return;
    }

    if (kind === "execute" || /^(?:run_command|bash|terminal|execute_command|shell)$/.test(toolName)) {
      const command = rawInput.command ?? rawInput.CommandLine ?? rawInput.cmd;
      if (typeof command !== "string") return;
      for (const path of skillDocumentPathsInCommand(command)) {
        this.pool.onEvent?.({
          type: "skill",
          sessionId: this.sessionId,
          source: "file-read",
          path: isAbsolute(path) ? path : resolve(this.cwd, path),
          via: "main",
        });
      }
    }
  }

  finish(outcome) {
    if (this.current === null) return;
    const current = this.current;
    this.current = null;
    clearTimeout(current.timer);
    current.resolve({
      ...outcome,
      resumeFailed: outcome.resumeFailed === true || this.resumeMismatch === true,
      sessionId: this.sessionId,
      cwd: this.cwd,
    });
  }

  /**
   * @param {string} prompt
   * @param {{timeoutMs?: number}} [options]
   */
  async send(prompt, options = {}) {
    if (this.closed) return { ok: false, error: "session is closed", sessionId: this.sessionId, cwd: this.cwd };
    if (this.current !== null) {
      return { ok: false, error: "a turn is already in flight", sessionId: this.sessionId, cwd: this.cwd };
    }
    const ready = await this.ready;
    if (ready.ok !== true) {
      this.closed = true;
      return {
        ok: false,
        resumeFailed: this.resumeId !== null,
        error: ready.error ?? "session could not be opened",
        sessionId: this.sessionId,
        cwd: this.cwd,
      };
    }
    const timeoutMs = Number(options.timeoutMs);
    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
    this.text = "";
    this.pendingTools.clear();
    return new Promise((resolveTurn) => {
      const timer = bounded
        ? setTimeout(() => {
            this.finish({ ok: false, timedOut: true, error: `turn timed out after ${timeoutMs}ms` });
            this.interrupt().catch(() => {});
          }, timeoutMs)
        : null;
      this.current = { resolve: resolveTurn, timer };
      this.pool
        .request("session/prompt", promptParams({ sessionId: this.sessionId, prompt }))
        .then((result) => {
          if (result?.usage !== undefined) this.emitUsage(result.usage);
          const stopReason = String(result?.stopReason ?? result?.stop_reason ?? "end_turn");
          const failed = stopReason === "error" || stopReason === "refusal" || stopReason === "cancelled";
          this.finish({
            ok: !failed,
            result: this.text,
            error: failed ? `turn ended with stopReason=${stopReason}` : null,
          });
        })
        .catch((err) => {
          this.finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
        });
    });
  }

  async interrupt() {
    if (this.closed || this.sessionId === null) return;
    this.pool.notify("session/cancel", { sessionId: this.sessionId });
  }

  async close() {
    const sid = this.sessionId;
    this.closed = true;
    this.finish({ ok: false, error: "session is closed" });
    if (sid !== null && sid !== "") {
      try {
        await this.pool.request("session/close", { sessionId: sid });
      } catch {
        // Server already exited or session already closed.
      }
    }
  }
}

/**
 * One `agy acp` server process, serving the sessions of one lane identity.
 *
 * @param {{opts: object, log: (line: string) => void, bin?: string,
 *   onEvent?: (event: object) => void, env: object}} input
 */
function createAntigravityServer(input) {
  const log = input.log;
  const opts = input.opts;
  const sessions = new Set();
  let nextId = 1;
  const pending = new Map();
  let initError = null;
  let runtimeVersion = null;

  const child = spawn(input.bin ?? "agy", acpServerArgs(), {
    env: input.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  const failAll = (error) => {
    for (const [, entry] of pending) entry.reject(new Error(error));
    pending.clear();
    for (const session of sessions) session.finish({ ok: false, error });
  };

  child.stdin.on("error", (err) => {
    log(`antigravity: stdin error: ${err.message}`);
    failAll(`session stdin closed: ${err.message}`);
  });
  child.on("error", (err) => {
    initError = `spawn error: ${err.message}`;
    log(`antigravity: ${initError}`, { level: "error", event: "turn_spawn_failed" });
    failAll(initError);
  });
  child.on("exit", (code, signal) => {
    initError = `antigravity acp exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
    log(`antigravity: ${initError}`);
    failAll(initError);
    for (const session of sessions) session.closed = true;
  });
  child.stderr.on(
    "data",
    lineSplitter((line) => {
      if (/ERROR|WARN/i.test(line)) log(`antigravity: ${line.slice(0, 300)}`);
    }),
  );

  const write = (value) => {
    try {
      writeJsonLine(child.stdin, value);
    } catch (err) {
      log(`antigravity: write failed: ${err.message}`);
    }
  };

  const requestRaw = (method, params) => {
    if (initError !== null) return Promise.reject(new Error(initError));
    const id = nextId++;
    return new Promise((resolveReq, rejectReq) => {
      pending.set(id, { resolve: resolveReq, reject: rejectReq });
      write({ jsonrpc: "2.0", id, method, params });
    });
  };

  const handshake = requestRaw("initialize", {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientInfo: CLIENT_INFO,
    clientCapabilities: {},
  })
    .then((result) => {
      const version = result?.agentInfo?.version;
      if (typeof version === "string" && version.trim() !== "") {
        runtimeVersion = version.trim();
      }
      return result;
    })
    .catch((err) => {
      initError = `initialize failed: ${err.message}`;
      log(`antigravity: ${initError}`);
      throw err;
    });

  const request = async (method, params) => {
    await handshake;
    return requestRaw(method, params);
  };

  const notify = (method, params) => {
    if (initError !== null) return;
    write({ jsonrpc: "2.0", method, params });
  };

  const server = {
    actorKind: "antigravity",
    get pid() {
      return child.pid ?? null;
    },
    get runtimeVersion() {
      return runtimeVersion;
    },
    request,
    notify,
    log,
    onEvent: input.onEvent ?? null,
    openSession(options) {
      const session = new AntigravitySession({
        pool: server,
        opts,
        cwd: options.cwd,
        sessionId: options.sessionId ?? null,
        role: options.role,
        skillPath: options.skillPath ?? null,
        systemPrompt: options.systemPrompt ?? null,
      });
      sessions.add(session);
      return session;
    },
    async close() {
      for (const session of sessions) await session.close();
      sessions.clear();
      try {
        child.stdin.end();
      } catch {
        // Already closed.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    },
    get size() {
      return sessions.size;
    },
  };

  child.stdout.on(
    "data",
    lineSplitter((line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        log(`antigravity: non-JSON output: ${line.slice(0, 200)}`);
        return;
      }
      // A response to one of our requests.
      if (message.id !== undefined && message.method === undefined) {
        const entry = pending.get(message.id);
        if (entry === undefined) return;
        pending.delete(message.id);
        if (message.error !== undefined && message.error !== null) {
          const err = new Error(String(message.error.message ?? "antigravity acp error"));
          if (typeof message.error.code === "number") err.code = message.error.code;
          entry.reject(err);
        } else {
          entry.resolve(message.result ?? {});
        }
        return;
      }
      // A request from the server (e.g. session/request_permission): answer, never hang.
      if (message.id !== undefined && typeof message.method === "string") {
        const reply = serverReply(message.method, message.params);
        write({ jsonrpc: "2.0", id: message.id, result: reply });
        return;
      }
      // A notification.
      if (typeof message.method === "string") {
        const params = message.params ?? {};
        if (message.method === "session/update") {
          const sid = params.sessionId ?? params.session_id;
          for (const session of sessions) {
            if (session.sessionId !== null && (sid === undefined || session.sessionId === sid)) {
              session.handleUpdate(params);
            }
          }
        }
      }
    }),
  );

  return server;
}

/**
 * The Antigravity kind pool: one `agy acp` server per distinct lane identity.
 *
 * @param {{opts?: object, log?: (line: string) => void, bin?: string,
 *   onEvent?: (event: object) => void, env?: NodeJS.ProcessEnv}} input
 */
export function createAntigravityPool(input = {}) {
  const opts = input.opts ?? {};
  const servers = new Map();
  const serverFor = (agentEnv) => {
    const key = String(agentEnv?.[AGENT_ENV] ?? "");
    let server = servers.get(key);
    if (server === undefined) {
      server = createAntigravityServer({
        opts,
        log: input.log ?? (() => {}),
        bin: input.bin,
        onEvent: input.onEvent,
        env: { ...(input.env ?? process.env), ...(agentEnv ?? {}), TP_NODE: process.execPath },
      });
      servers.set(key, server);
    }
    return server;
  };
  return {
    actorKind: "antigravity",
    get pid() {
      return servers.get("")?.pid ?? null;
    },
    openSession(options) {
      return serverFor(options.agentEnv).openSession({
        cwd: options.cwd,
        sessionId: options.sessionId ?? null,
        role: options.role,
        skillPath: options.skillPath ?? null,
        systemPrompt: options.systemPrompt ?? null,
      });
    },
    async close() {
      for (const server of servers.values()) await server.close();
      servers.clear();
    },
    get size() {
      let total = 0;
      for (const server of servers.values()) total += server.size;
      return total;
    },
  };
}
