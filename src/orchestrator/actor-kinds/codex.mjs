/**
 * Codex's resident session adapter.
 *
 * A `codex app-server --listen stdio://` process serves the threads of one lane
 * identity (TP-0567). Server pooling, handshake gating, JSON-RPC 2.0 framing,
 * EPIPE safety, structured `cleanExit`, single-flight turns, and TP-0419 skill
 * tracking live in `kind-session.mjs`; this module translates only Codex's
 * app-server dialect.
 *
 * Verified against codex-cli 0.161.0 (`app-server generate-json-schema`).
 */

import { SUPPLEMENT_FAILURE_REASON, TURN_OUTCOME } from "../../foundation/board-vocabulary.mjs";
import { isValidModelId } from "../../foundation/llm-routing.mjs";
import { CAPABILITY_REASON, RESUME_VERDICT } from "../adapter-capabilities.mjs";
import { composeRoleSystemPrompt, createJsonRpcAdapter } from "../kind-session.mjs";

const CLIENT_INFO = Object.freeze({ name: "meerkat-taskpanel-loop", version: "1.0.0" });

/**
 * The thread's approval/sandbox posture.
 *
 * @returns {{approvalPolicy: string, sandbox: string}}
 */
export function threadPolicy() {
  return { approvalPolicy: "never", sandbox: "danger-full-access" };
}

/**
 * The resident role skill as developer instructions.
 *
 * @param {string|null|undefined} skillPath
 * @param {string|null|undefined} [systemPrompt]
 * @returns {string|null}
 */
export function skillDeveloperInstructions(skillPath, systemPrompt) {
  return composeRoleSystemPrompt({ skillPath, systemPrompt }).inlineText;
}

/**
 * `thread/start` params for one session.
 *
 * @param {{opts?: object, cwd: string, developerInstructions?: string|null}} input
 */
export function threadStartParams(input) {
  const params = { cwd: input.cwd, ...threadPolicy() };
  if (typeof input.model === "string" && isValidModelId(input.model.trim())) {
    params.model = input.model.trim();
  }
  if (typeof input.developerInstructions === "string" && input.developerInstructions !== "") {
    params.developerInstructions = input.developerInstructions;
  }
  return params;
}

/**
 * `thread/resume` params for one stored session.
 *
 * @param {{opts?: object, cwd?: string, threadId: string, model?: string|null, developerInstructions?: string|null}} input
 */
export function threadResumeParams(input) {
  const params = { threadId: input.threadId, ...threadPolicy() };
  if (typeof input.cwd === "string" && input.cwd !== "") params.cwd = input.cwd;
  if (typeof input.model === "string" && isValidModelId(input.model.trim())) {
    params.model = input.model.trim();
  }
  if (typeof input.developerInstructions === "string" && input.developerInstructions !== "") {
    params.developerInstructions = input.developerInstructions;
  }
  return params;
}

/**
 * `turn/start` params. The user input is one text item.
 *
 * @param {{threadId: string, prompt: string}} input
 */
export function turnStartParams(input) {
  return { threadId: input.threadId, input: [{ type: "text", text: String(input.prompt) }] };
}

/** A reported token counter, or null when the runtime did not report it. */
function countOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/** One `TokenUsageBreakdown` -> the four telemetry counters (plan §3.3, §4.2). */
function tokenBreakdown(breakdown) {
  if (breakdown === null || typeof breakdown !== "object") return null;
  const tokens = {
    input: countOrNull(breakdown.inputTokens),
    output: countOrNull(breakdown.outputTokens),
    cacheRead: countOrNull(breakdown.cachedInputTokens),
    cacheWrite: countOrNull(breakdown.cacheWriteInputTokens),
  };
  return Object.values(tokens).every((value) => value === null) ? null : tokens;
}

/** A pending request that must be answered rather than left hanging. */
function serverReply(method, params) {
  if (/requestUserInput|toolRequestUserInput|mcpServer\/elicitation/i.test(method)) {
    return { answers: {}, action: "decline" };
  }
  if (/"permissions"/i.test(JSON.stringify(params ?? {})) || /permissions/i.test(method)) {
    const requested = params?.permissions ?? params?.profile ?? {};
    return { permissions: requested };
  }
  return { decision: "accept" };
}

const NON_TOOL_ITEM_TYPES = new Set(["agentMessage", "userMessage", "reasoning", "plan", ""]);

/** Whether a Codex `item/started`/`item/completed` item represents a tool/action in flight. */
function isToolItemType(type) {
  const kind = String(type ?? "");
  if (NON_TOOL_ITEM_TYPES.has(kind)) return false;
  return (
    kind === "commandExecution" ||
    kind === "mcpToolCall" ||
    kind === "fileChange" ||
    kind === "webSearch" ||
    kind === "collabAgentToolCall" ||
    /tool|command|exec|mcp/i.test(kind)
  );
}

function noteCommandItem(item, ctx) {
  if (item?.type !== "commandExecution") return;
  const status = String(item.status ?? "");
  if (status === "failed" || status === "declined" || status === "inProgress") return;
  const exitCode =
    typeof item.exitCode === "number" && Number.isFinite(item.exitCode)
      ? Math.trunc(item.exitCode)
      : null;
  if (exitCode !== null && exitCode !== 0) return;
  if (typeof item.command !== "string") return;
  const cwd = typeof item.cwd === "string" && item.cwd !== "" ? item.cwd : ctx.cwd;
  ctx.skills.recordCompleted({
    kind: "shell",
    cmd: item.command,
    cwd,
    resolveRelative: true,
    catalog: false,
    via: "main",
  });
}

const codexPool = createJsonRpcAdapter({
  actorKind: "codex",
  defaultBin: "codex",
  exitLabel: "codex app-server",
  serverArgs: () => ["app-server", "--listen", "stdio://"],
  stderrFilter: /ERROR|WARN/i,
  initState: () => ({ threadId: null, model: null, turnId: null, text: "" }),
  capabilities: {
    terminalObserved: true,
    resumeRejected: true,
    async supplement(input, ctx) {
      if (ctx.closed || ctx.state.threadId === null || !ctx.isCurrentTurn()) {
        return { ok: false, retryable: false, reason: SUPPLEMENT_FAILURE_REASON.SESSION_CLOSED };
      }
      if (ctx.state.turnId === null) {
        return { ok: false, retryable: true, reason: SUPPLEMENT_FAILURE_REASON.TURN_NOT_READY };
      }
      const text = typeof input === "string" ? input : String(input?.text ?? input?.body ?? "");
      try {
        await ctx.rpc.request("turn/steer", {
          threadId: ctx.state.threadId,
          expectedTurnId: ctx.state.turnId,
          input: [{ type: "text", text }],
        });
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          ctx.closed ||
          /no active turn|turn.*(ended|completed|not found|closed)|expectedTurnId|stale/i.test(msg)
        ) {
          return {
            ok: false,
            retryable: false,
            reason: SUPPLEMENT_FAILURE_REASON.SESSION_CLOSED,
            error: msg,
          };
        }
        if (/not ready|starting|busy|try again/i.test(msg)) {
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

  async handshake({ requestRaw, notifyRaw }) {
    await requestRaw("initialize", {
      clientInfo: CLIENT_INFO,
      capabilities: { experimentalApi: true },
    });
    notifyRaw("initialized");
  },

  onServerRequest: serverReply,
  routeKey: (_method, params) => params?.threadId ?? params?.thread?.id,

  async open({ opts, cwd, sessionId: resumeId, composedPrompt, model }, ctx) {
    const params =
      resumeId === null
        ? threadStartParams({ opts, cwd, model, developerInstructions: composedPrompt })
        : threadResumeParams({ opts, cwd, threadId: resumeId, model, developerInstructions: composedPrompt });
    const method = resumeId === null ? "thread/start" : "thread/resume";
    let result;
    try {
      result = await ctx.rpc.request(method, params);
    } catch (err) {
      if (resumeId !== null && err?.fromServer === true && err?.rpcMethod === "thread/resume") {
        ctx.recordResumeVerdict(RESUME_VERDICT.REJECTED, CAPABILITY_REASON.RESUME_RPC_REJECTED);
      }
      throw err;
    }
    const thread = result?.thread ?? {};
    const threadId = String(thread.id ?? resumeId ?? "");
    const sid = String(thread.sessionId ?? thread.id ?? resumeId ?? ctx.sessionId ?? "");
    if (threadId === "" || sid === "") {
      if (resumeId !== null) {
        ctx.recordResumeVerdict(
          RESUME_VERDICT.REJECTED,
          CAPABILITY_REASON.RESUME_MISSING_SESSION_ID,
        );
      }
      return { ok: false, error: "codex thread open returned no thread id" };
    }
    ctx.state.threadId = threadId;
    ctx.setRouteId(threadId);
    if (!ctx.learnSessionId(sid, { verify: threadId, strict: true })) {
      ctx.recordResumeVerdict(
        RESUME_VERDICT.REJECTED,
        CAPABILITY_REASON.RESUME_SESSION_ID_MISMATCH,
      );
      return { ok: false, error: `resumed thread id mismatch (${threadId} != ${resumeId})` };
    }
    if (resumeId !== null) {
      ctx.recordResumeVerdict(RESUME_VERDICT.NOT_REJECTED, CAPABILITY_REASON.RESUME_CONFIRMED);
    }
    ctx.state.model = typeof thread.model === "string" && thread.model !== "" ? thread.model : null;
    ctx.emit({
      type: "init",
      cwd,
      ...(ctx.state.model === null ? {} : { model: ctx.state.model }),
    });
    return { ok: true };
  },

  send(prompt, ctx) {
    ctx.state.text = "";
    ctx.state.turnId = null;
    return ctx.rpc
      .request("turn/start", turnStartParams({ threadId: ctx.state.threadId, prompt }))
      .then((result) => {
        if (!ctx.isCurrentTurn()) return;
        if (typeof result?.turn?.id === "string") ctx.state.turnId = result.turn.id;
      });
  },

  onNotification(method, params, ctx) {
    if (method === "turn/completed" && params?.threadId === ctx.state.threadId) {
      ctx.state.turnId = null;
      ctx.markTerminalObserved();
      const turn = params.turn ?? {};
      const failed = turn.status === "failed";
      const runtimeDurationMs = countOrNull(turn.durationMs);
      ctx.finish({
        ok: !failed,
        terminal: true,
        result: ctx.state.text,
        error: failed ? String(turn.error?.message ?? turn.error ?? "turn failed") : null,
        ...(runtimeDurationMs === null ? {} : { runtimeDurationMs }),
      });
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const item = params?.item ?? {};
      const itemType = typeof item.type === "string" ? item.type : "";
      if (
        itemType !== "" &&
        itemType !== "agentMessage" &&
        itemType !== "userMessage" &&
        itemType !== "reasoning"
      ) {
        ctx.recordToolCall?.(typeof item.id === "string" ? item.id : null);
      }
      const text = typeof item.text === "string" ? item.text : "";
      if (text !== "") ctx.state.text = text;
      const toolId = typeof item.id === "string" && item.id !== "" ? item.id : null;
      if (isToolItemType(item.type)) {
        if (method === "item/started") {
          ctx.toolStart(toolId, item.type, {
            command: typeof item.command === "string" ? item.command : null,
          });
        } else {
          const exitCode =
            typeof item.exitCode === "number" && Number.isFinite(item.exitCode)
              ? Math.trunc(item.exitCode)
              : null;
          ctx.toolEnd(toolId, {
            exitCode,
            isError: item.status === TURN_OUTCOME.FAILED || (exitCode !== null && exitCode !== 0),
          });
        }
      } else {
        ctx.activity(method);
      }
      if (method === "item/completed") noteCommandItem(item, ctx);
      return;
    }
    ctx.activity(method);
    if (method === "item/agentMessage/delta") {
      if (typeof params?.delta === "string") ctx.state.text += params.delta;
      return;
    }
    if (method === "error") {
      ctx.log(`codex[${ctx.cwd}] error: ${String(params?.message ?? params?.error ?? "").slice(0, 300)}`);
      return;
    }
    if (method === "thread/tokenUsage/updated" && params?.threadId === ctx.state.threadId) {
      const tokens = tokenBreakdown(params?.tokenUsage?.total);
      if (tokens !== null) {
        ctx.emit({
          type: "usage",
          ...(ctx.state.model === null ? {} : { models: [ctx.state.model] }),
          tokens,
          costUsd: null,
          cumulative: true,
          tokenSource: "runtime-report",
        });
      }
      return;
    }
    if (method === "turn/started" && params?.threadId === ctx.state.threadId && typeof params.turn?.id === "string") {
      ctx.state.turnId = params.turn.id;
    }
  },

  async interrupt(ctx) {
    if (ctx.closed || ctx.state.threadId === null || ctx.state.turnId === null) return;
    try {
      await ctx.rpc.request("turn/interrupt", {
        threadId: ctx.state.threadId,
        turnId: ctx.state.turnId,
      });
    } catch {
      // Already finished.
    }
  },
});

export function createCodexPool(input) {
  return codexPool(input);
}
