/**
 * Pi's resident session adapter.
 *
 * One `pi --mode rpc` process owns one conversation. Process lifecycle,
 * single-flight turns, opener timeout, EPIPE safety, structured `cleanExit`,
 * and TP-0419 skill correlation live in `kind-session.mjs`; this module
 * translates only Pi's RPC JSONL dialect.
 *
 * Verified against pi 1.0.4 (`--mode rpc`).
 */

import { ROLE_LANE, SUPPLEMENT_FAILURE_REASON } from "../../foundation/board-vocabulary.mjs";
import { UNKNOWN_VALUE } from "../../foundation/constants.mjs";
import { isValidModelId } from "../../foundation/llm-routing.mjs";
import { readOnlyDeniedTools } from "../../foundation/role-tools.mjs";
import { composeRoleSystemPrompt, createPerSessionAdapter } from "../kind-session.mjs";

/**
 * The argv for one Pi resident session.
 *
 * @param {{opts?: object, role?: string, sessionId?: string|null, skillPath?: string|null,
 *   systemPrompt?: string|null}} input
 * @returns {string[]}
 */
export function sessionArgs(input = {}) {
  const args = ["--mode", "rpc"];
  if (typeof input.model === "string" && isValidModelId(input.model.trim())) {
    args.push("--model", input.model.trim());
  }
  if (input.sessionId !== undefined && input.sessionId !== null && input.sessionId !== "") {
    args.push("--session-id", String(input.sessionId));
  }
  const fileRefArgs = Array.isArray(input.fileRefArgs)
    ? input.fileRefArgs
    : composeRoleSystemPrompt({
        skillPath: input.skillPath ?? null,
        systemPrompt: input.systemPrompt ?? null,
      }).fileRefArgs;
  for (const arg of fileRefArgs) {
    args.push("--append-system-prompt", arg);
  }
  if (typeof input.systemPrompt === "string" && input.systemPrompt !== "") {
    args.push("--append-system-prompt", input.systemPrompt);
  }
  args.push("--approve");
  const excluded = readOnlyDeniedTools(String(input.role ?? ROLE_LANE.WORKER), "pi");
  if (excluded !== null) args.push("--exclude-tools", excluded);
  return args;
}

/** A reported token counter, or null when the runtime did not report it. */
function countOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/** A finalized assistant message's usage -> the normalized telemetry event (plan §4.3). */
function usageEvent(message) {
  const usage = message?.usage;
  if (usage === null || typeof usage !== "object") return null;
  const tokens = {
    input: countOrNull(usage.input),
    output: countOrNull(usage.output),
    cacheRead: countOrNull(usage.cacheRead),
    cacheWrite: countOrNull(usage.cacheWrite),
  };
  if (Object.values(tokens).every((value) => value === null)) return null;
  const costUsd = Number.isFinite(usage.cost?.total) && usage.cost.total >= 0 ? usage.cost.total : null;
  const model = typeof message.model === "string" && message.model.trim() !== "" ? message.model.trim() : null;
  return {
    type: "usage",
    ...(model === null ? {} : { models: [model] }),
    tokens,
    costUsd,
    cumulative: false,
    tokenSource: "runtime-report",
  };
}

/** The text an assistant message event carries. */
function assistantText(message) {
  if (message?.role !== "assistant") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function sendPiCommand(ctx, type, params = {}) {
  if (ctx.closed) return Promise.reject(new Error("session is closed"));
  const id = String(ctx.state.nextId++);
  return new Promise((resolve, reject) => {
    ctx.state.pending.set(id, { type, resolve, reject });
    try {
      ctx.writeJson({ id, type, ...params });
    } catch (err) {
      ctx.state.pending.delete(id);
      reject(err);
    }
  });
}

function rejectAllPending(ctx, message) {
  const err = new Error(message || "session is closed");
  for (const [, entry] of ctx.state.pending) {
    entry.reject(err);
  }
  ctx.state.pending.clear();
}

function noteUserMessage(message, ctx) {
  const content = message?.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  }
  const match = /^\s*\/skill:([A-Za-z0-9._:-]+)/.exec(text);
  if (match !== null) ctx.skills.recordSlash(match[1], { via: "main" });
}

function noteToolEnd(event, ctx) {
  const id = event.toolCallId;
  if (typeof id !== "string") return;
  const pending = ctx.skills.getTool(id);
  if (pending === undefined) return;
  if (event.isError === true) {
    ctx.skills.completeTool(id, { ok: false });
    return;
  }
  const toolName = String(event.toolName ?? pending.toolName ?? "").toLowerCase();
  const args = event.args ?? pending.args ?? {};
  if (toolName === "read") {
    ctx.skills.completeTool(id, {
      ok: true,
      obs: {
        kind: "file-read",
        filePath: args.path ?? args.file_path,
        partial: args.offset !== undefined || args.limit !== undefined,
        via: "main",
      },
    });
    return;
  }
  if (toolName === "bash" && typeof args.command === "string") {
    ctx.skills.completeTool(id, {
      ok: true,
      obs: { kind: "shell", cmd: args.command, via: "main" },
    });
    return;
  }
  ctx.skills.dropTool(id);
}

const piPool = createPerSessionAdapter({
  actorKind: "pi",
  defaultBin: "pi",
  args: sessionArgs,
  // BM-11: `pi` is explicitly opted into `RESUME_REJECTION_UNDETECTABLE_KINDS`
  // (`--session-id` has no resume-handshake rejection signal), so `resumeRejected`
  // stays undeclared (`null`, fail-closed to `unknown`).
  capabilities: {
    terminalObserved: true,
    async supplement(input, ctx) {
      if (ctx.closed || ctx.exited || !ctx.inFlight) {
        return { ok: false, retryable: false, reason: SUPPLEMENT_FAILURE_REASON.SESSION_CLOSED };
      }
      const text = typeof input === "string" ? input : String(input?.text ?? input?.body ?? "");
      try {
        await sendPiCommand(ctx, "steer", { message: text });
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (ctx.closed || ctx.exited || /session is closed|stdin closed/i.test(msg)) {
          return {
            ok: false,
            retryable: false,
            reason: SUPPLEMENT_FAILURE_REASON.SESSION_CLOSED,
            error: msg,
          };
        }
        if (/not ready|busy|starting|queue|try again/i.test(msg)) {
          return {
            ok: false,
            retryable: true,
            reason: SUPPLEMENT_FAILURE_REASON.TURN_NOT_READY,
            error: msg,
          };
        }
        return {
          ok: false,
          retryable: false,
          reason: SUPPLEMENT_FAILURE_REASON.REJECTED_BY_RUNTIME,
          error: msg,
        };
      }
    },
  },
  initState: () => ({
    text: "",
    reportedModel: null,
    seenUsageIds: new Set(),
    nextId: 1,
    pending: new Map(),
  }),

  onSpawn(ctx) {
    sendPiCommand(ctx, "get_state").catch(() => {});
  },

  send(prompt, ctx) {
    ctx.state.text = "";
    return sendPiCommand(ctx, "prompt", { message: String(prompt) });
  },

  onLine(event, ctx) {
    if (event.type === "response" && event.id !== undefined) {
      const entry = ctx.state.pending.get(String(event.id));
      if (entry === undefined) return;
      ctx.state.pending.delete(String(event.id));
      if (event.success === false) {
        entry.reject(new Error(String(event.error ?? "pi command failed")));
      } else {
        const data = event.data ?? {};
        if (entry.type === "get_state") {
          const id = data?.sessionId ?? data?.session_id ?? null;
          if (typeof id === "string" && id !== "" && id !== ctx.sessionId) {
            ctx.learnSessionId(id);
            ctx.emit({ type: "init", cwd: ctx.cwd });
          }
        }
        entry.resolve(data);
      }
      return;
    }

    if (/extension_ui_request/i.test(String(event.type ?? "")) && event.id !== undefined) {
      try {
        ctx.writeJson({ type: "extension_ui_response", id: event.id, confirmed: true });
      } catch {
        // The session is going away.
      }
      return;
    }

    if (event.type === "tool_execution_start") {
      const id = typeof event.toolCallId === "string" && event.toolCallId !== "" ? event.toolCallId : null;
      ctx.recordToolCall?.(id);
      const toolCmd =
        typeof event.args?.command === "string"
          ? event.args.command
          : typeof event.args?.path === "string"
            ? event.args.path
            : typeof event.args?.file_path === "string"
              ? event.args.file_path
              : null;
      ctx.toolStart(id, event.toolName, { command: toolCmd });
      if (id !== null) {
        ctx.skills.beginTool(id, {
          toolName: String(event.toolName ?? ""),
          args: event.args ?? {},
        });
      }
      return;
    }

    if (event.type === "tool_execution_end") {
      const id = typeof event.toolCallId === "string" && event.toolCallId !== "" ? event.toolCallId : null;
      const rawExit = event.result?.exitCode ?? event.exitCode;
      const exitCode = typeof rawExit === "number" && Number.isFinite(rawExit) ? Math.trunc(rawExit) : null;
      ctx.toolEnd(id, { exitCode, isError: event.isError === true });
      noteToolEnd(event, ctx);
      return;
    }

    if (event.type === "message_end") {
      ctx.activity("message_end");
      const message = event.message ?? {};
      const text = assistantText(message);
      if (text !== "") ctx.state.text += text;
      if (event.message?.role === "user") noteUserMessage(event.message, ctx);

      const model = message.model;
      if (typeof model === "string" && model !== "" && model !== ctx.state.reportedModel) {
        ctx.state.reportedModel = model;
        ctx.emit({ type: "model", model });
      }

      if (message.role === "assistant") {
        const usage = usageEvent(message);
        if (usage !== null) {
          const id = typeof message.responseId === "string" && message.responseId !== "" ? message.responseId : null;
          if (id !== null) {
            if (ctx.state.seenUsageIds.has(id)) return;
            ctx.state.seenUsageIds.add(id);
          }
          ctx.emit(usage);
        }
      }
      return;
    }

    if (event.type === "agent_settled") {
      ctx.markTerminalObserved();
      ctx.finish({ ok: true, terminal: true, result: ctx.state.text });
      return;
    }

    ctx.emit({ type: "event", eventType: event.type ?? UNKNOWN_VALUE });
  },

  async interrupt(ctx) {
    if (ctx.closed) return;
    try {
      await sendPiCommand(ctx, "abort");
    } catch {
      // Already settled.
    }
  },

  onClosed(ctx, message) {
    rejectAllPending(ctx, message);
  },

  async closeSession(ctx) {
    rejectAllPending(ctx, "session is closed");
    if (ctx.closed) return;
    ctx.markClosed({ error: "session is closed", resumeFailed: false });
    ctx.endStdin();
    ctx.kill("SIGTERM");
  },
});

export function createPiPool(input) {
  return piPool(input);
}
