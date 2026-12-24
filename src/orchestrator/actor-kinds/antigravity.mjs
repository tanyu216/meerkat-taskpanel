/**
 * Antigravity's resident session adapter (`agy acp`).
 *
 * One `agy acp --stdio --dangerously-skip-permissions` process serves the
 * sessions of one lane identity (TP-0567). Server pooling, handshake gating,
 * JSON-RPC 2.0 framing, EPIPE safety, structured `cleanExit`, single-flight
 * turns, and TP-0419 skill tracking live in `kind-session.mjs`; this module
 * translates only Antigravity's ACP dialect.
 *
 * Verified against Antigravity CLI (`agy`) 1.5.23 (`agy acp --stdio`).
 */

import { TURN_OUTCOME } from "../../foundation/board-vocabulary.mjs";
import { isValidModelId } from "../../foundation/llm-routing.mjs";
import { CAPABILITY_REASON, RESUME_VERDICT } from "../adapter-capabilities.mjs";
import { composeRoleSystemPrompt, createJsonRpcAdapter } from "../kind-session.mjs";

const CLIENT_INFO = Object.freeze({ name: "meerkat-taskpanel-loop", version: "1.0.0" });
const ACP_PROTOCOL_VERSION = 1;
const JSONRPC_METHOD_NOT_FOUND = -32601;

/**
 * The argv for the Antigravity ACP server process.
 *
 * @returns {string[]}
 */
export function acpServerArgs() {
  return ["acp", "--stdio", "--dangerously-skip-permissions"];
}

/**
 * The resident role skill + card system prompt for `_meta.antigravity.systemPrompt.append`.
 *
 * @param {string|null|undefined} skillPath
 * @param {string|null|undefined} [systemPrompt]
 * @returns {string|null}
 */
export function skillSystemPrompt(skillPath, systemPrompt) {
  return composeRoleSystemPrompt({ skillPath, systemPrompt }).inlineText;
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
 * `session/set_model` params for switching an ACP session's active model (ADR 0055 §4.1).
 *
 * @param {{sessionId: string, modelId: string}} input
 */
export function setModelParams(input) {
  return {
    sessionId: String(input.sessionId),
    modelId: String(input.modelId),
  };
}

/**
 * Auto-approve an ACP `session/request_permission` request so an unattended
 * supervisor turn never stalls on a prompt.
 *
 * @param {object|null|undefined} params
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

function usagePayloadFrom(container) {
  if (container === null || typeof container !== "object") return null;
  const nested =
    container.usage !== null && typeof container.usage === "object" ? container.usage : null;
  if (nested === null) return container;
  return {
    cost: container.cost,
    costUsd: container.costUsd,
    cost_usd: container.cost_usd,
    ...nested,
  };
}

function emitUsage(payload, ctx) {
  const usage = usageFromPayload(payload);
  if (usage === null) return;
  const runtimeVersion = ctx.serverMeta.runtimeVersion;
  ctx.emit({
    type: "usage",
    ...(ctx.state.model === null ? {} : { models: [ctx.state.model] }),
    tokens: usage.tokens,
    costUsd: usage.costUsd,
    cumulative: true,
    tokenSource: "runtime-report",
    ...(runtimeVersion === null ? {} : { runtimeVersion }),
  });
}

function isTerminalToolStatus(status) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function noteCompletedTool(id, update, ctx) {
  const entry = ctx.skills.getTool(id);
  if (entry === undefined) return;
  if (update?.isError === true) {
    ctx.skills.completeTool(id, { ok: false });
    return;
  }
  const rawInput = entry.rawInput ?? {};
  const toolName = String(entry.toolName ?? "").toLowerCase();
  const kind = String(entry.kind ?? "").toLowerCase();

  if (kind === "read" || /^(?:read_file|view_file|read)$/.test(toolName)) {
    const filePath = rawInput.path ?? rawInput.file_path ?? rawInput.AbsolutePath ?? rawInput.Path;
    const partial =
      rawInput.offset !== undefined ||
      rawInput.limit !== undefined ||
      rawInput.StartLine !== undefined ||
      rawInput.EndLine !== undefined;
    ctx.skills.completeTool(id, {
      ok: true,
      obs: { kind: "file-read", filePath, partial, resolveRelative: true, via: "main" },
    });
    return;
  }

  if (kind === "execute" || /^(?:run_command|bash|terminal|execute_command|shell)$/.test(toolName)) {
    const cmd = rawInput.command ?? rawInput.CommandLine ?? rawInput.cmd;
    ctx.skills.completeTool(id, {
      ok: true,
      obs: { kind: "shell", cmd, resolveRelative: true, via: "main" },
    });
    return;
  }

  ctx.skills.dropTool(id);
}

const antigravityPool = createJsonRpcAdapter({
  actorKind: "antigravity",
  defaultBin: "agy",
  exitLabel: "antigravity acp",
  serverArgs: acpServerArgs,
  stderrFilter: /ERROR|WARN/i,
  initState: () => ({ model: null, text: "" }),
  capabilities: {
    terminalObserved: true,
    resumeRejected: true,
  },

  async handshake({ requestRaw }) {
    const result = await requestRaw("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: CLIENT_INFO,
      clientCapabilities: {},
    });
    const version = result?.agentInfo?.version;
    return {
      runtimeVersion: typeof version === "string" && version.trim() !== "" ? version.trim() : null,
    };
  },

  onServerRequest: (method, params) =>
    method === "session/request_permission" ? permissionReply(params) : {},

  routeKey: (method, params) =>
    method === "session/update" ? (params?.sessionId ?? params?.session_id) : null,

  async open({ cwd, sessionId: resumeId, composedPrompt, model }, ctx) {
    let result;
    if (resumeId === null) {
      result = await ctx.rpc.request("session/new", sessionNewParams({ cwd, systemPrompt: composedPrompt }));
    } else {
      const params = sessionResumeParams({ sessionId: resumeId, cwd, systemPrompt: composedPrompt });
      try {
        result = await ctx.rpc.request("session/resume", params);
      } catch (err) {
        if (err?.code === JSONRPC_METHOD_NOT_FOUND || /method not found/i.test(String(err?.message ?? ""))) {
          try {
            result = await ctx.rpc.request("session/load", params);
          } catch (loadErr) {
            if (loadErr?.fromServer === true && loadErr?.rpcMethod === "session/load") {
              ctx.recordResumeVerdict(
                RESUME_VERDICT.REJECTED,
                CAPABILITY_REASON.RESUME_RPC_REJECTED,
              );
            }
            throw loadErr;
          }
        } else {
          if (err?.fromServer === true && err?.rpcMethod === "session/resume") {
            ctx.recordResumeVerdict(
              RESUME_VERDICT.REJECTED,
              CAPABILITY_REASON.RESUME_RPC_REJECTED,
            );
          }
          throw err;
        }
      }
    }
    const id = String(result?.sessionId ?? result?.session_id ?? resumeId ?? "");
    if (id === "") {
      if (resumeId !== null) {
        ctx.recordResumeVerdict(
          RESUME_VERDICT.REJECTED,
          CAPABILITY_REASON.RESUME_MISSING_SESSION_ID,
        );
      }
      return { ok: false, error: "antigravity session open returned no session id" };
    }
    ctx.setRouteId(id);
    if (!ctx.learnSessionId(id, { strict: true })) {
      ctx.recordResumeVerdict(
        RESUME_VERDICT.REJECTED,
        CAPABILITY_REASON.RESUME_SESSION_ID_MISMATCH,
      );
      return { ok: false, error: `resumed session id mismatch (${id} != ${resumeId})` };
    }
    if (resumeId !== null) {
      ctx.recordResumeVerdict(RESUME_VERDICT.NOT_REJECTED, CAPABILITY_REASON.RESUME_CONFIRMED);
    }
    ctx.state.model = modelFromPayload(result);
    const requestedModel =
      typeof model === "string" && isValidModelId(model.trim()) ? model.trim() : null;
    if (requestedModel !== null && ctx.state.model !== requestedModel) {
      try {
        const setResult = await ctx.rpc.request(
          "session/set_model",
          setModelParams({ sessionId: id, modelId: requestedModel }),
        );
        ctx.state.model = modelFromPayload(setResult) ?? requestedModel;
      } catch (err) {
        ctx.log(
          `antigravity[${cwd}] session/set_model(${requestedModel}) failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    const runtimeVersion = ctx.serverMeta.runtimeVersion;
    ctx.emit({
      type: "init",
      cwd,
      ...(ctx.state.model === null ? {} : { model: ctx.state.model }),
      ...(runtimeVersion === null ? {} : { runtimeVersion }),
    });
    return { ok: true };
  },

  send(prompt, ctx) {
    ctx.state.text = "";
    return ctx.rpc
      .request("session/prompt", promptParams({ sessionId: ctx.sessionId, prompt }))
      .then((result) => {
        if (!ctx.isCurrentTurn()) return;
        ctx.markTerminalObserved();
        if (result?.usage !== undefined) emitUsage(usagePayloadFrom(result), ctx);
        const stopReason = String(result?.stopReason ?? result?.stop_reason ?? "end_turn");
        const failed = stopReason === "error" || stopReason === "refusal" || stopReason === "cancelled";
        ctx.finish({
          ok: !failed,
          terminal: true,
          result: ctx.state.text,
          error: failed ? `turn ended with stopReason=${stopReason}` : null,
        });
      });
  },

  onNotification(_method, params, ctx) {
    const update = params?.update !== null && typeof params?.update === "object" ? params.update : params ?? {};
    const kind = String(update.sessionUpdate ?? update.type ?? "");

    if (kind === "agent_message_chunk" || kind === "agent_message") {
      ctx.activity(kind);
      const chunk = contentText(update.content);
      if (chunk !== "") {
        ctx.state.text += chunk;
        ctx.emit({ type: "assistant", text: chunk.slice(0, 500) });
      }
      return;
    }

    if (kind === "tool_call") {
      const id = typeof update.toolCallId === "string" && update.toolCallId !== "" ? update.toolCallId : null;
      ctx.recordToolCall?.(id);
      if (isTerminalToolStatus(update.status)) {
        const rawExit = update.exitCode ?? update.rawOutput?.exitCode;
        const exitCode = typeof rawExit === "number" && Number.isFinite(rawExit) ? Math.trunc(rawExit) : null;
        ctx.toolEnd(id, { exitCode, isError: update.status === TURN_OUTCOME.FAILED || (exitCode !== null && exitCode !== 0) });
      } else {
        const cmd = typeof update.rawInput?.command === "string" ? update.rawInput.command : update.title ?? null;
        ctx.toolStart(id, update.toolName ?? update.title ?? update.kind, { command: cmd });
      }
      if (id !== null) {
        ctx.skills.beginTool(id, {
          toolName: String(update.toolName ?? update.title ?? ""),
          kind: String(update.kind ?? ""),
          rawInput: update.rawInput !== null && typeof update.rawInput === "object" ? update.rawInput : {},
        });
        if (update.status === "completed") noteCompletedTool(id, update, ctx);
        else if (isTerminalToolStatus(update.status)) ctx.skills.dropTool(id);
      }
      return;
    }

    if (kind === "tool_call_update") {
      const id = typeof update.toolCallId === "string" && update.toolCallId !== "" ? update.toolCallId : null;
      if (isTerminalToolStatus(update.status)) {
        const rawExit = update.exitCode ?? update.rawOutput?.exitCode;
        const exitCode = typeof rawExit === "number" && Number.isFinite(rawExit) ? Math.trunc(rawExit) : null;
        ctx.toolEnd(id, { exitCode, isError: update.status === TURN_OUTCOME.FAILED || (exitCode !== null && exitCode !== 0) });
      } else if (id !== null) {
        const cmd = typeof update.rawInput?.command === "string" ? update.rawInput.command : update.title ?? null;
        ctx.toolStart(id, update.toolName ?? update.title ?? update.kind, { command: cmd });
      } else {
        ctx.activity(kind);
      }
      if (id === null) return;
      ctx.recordToolCall?.(id);
      const existing = ctx.skills.getTool(id) ?? { toolName: "", kind: "", rawInput: {} };
      ctx.skills.beginTool(id, {
        toolName: String(update.toolName ?? update.title ?? existing.toolName),
        kind: String(update.kind ?? existing.kind),
        rawInput:
          update.rawInput !== null && typeof update.rawInput === "object"
            ? { ...existing.rawInput, ...update.rawInput }
            : existing.rawInput,
      });
      if (update.status === "completed") {
        noteCompletedTool(id, update, ctx);
      } else if (isTerminalToolStatus(update.status)) {
        ctx.skills.dropTool(id);
      }
      return;
    }

    ctx.activity(kind || "session/update");

    const model = modelFromPayload(update);
    if (model !== null && model !== ctx.state.model) {
      ctx.state.model = model;
      ctx.emit({ type: "model", model });
    }

    if (kind === "usage_update" || update.usage !== undefined) {
      emitUsage(usagePayloadFrom(update), ctx);
    }
  },

  interrupt(ctx) {
    if (ctx.closed || ctx.sessionId === null) return;
    ctx.rpc.notify("session/cancel", { sessionId: ctx.sessionId });
  },

  async closeSession(ctx, sid) {
    if (sid !== null && sid !== "") {
      try {
        await ctx.rpc.request("session/close", { sessionId: sid });
      } catch {
        // Server already exited or session already closed.
      }
    }
  },
});

export function createAntigravityPool(input = {}) {
  return antigravityPool(input);
}
