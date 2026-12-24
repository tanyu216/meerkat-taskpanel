/**
 * Claude Code's resident session adapter.
 *
 * One `claude -p --input-format stream-json --output-format stream-json` process
 * owns one conversation. Process lifecycle, single-flight turns, opener timeout,
 * EPIPE safety, structured `cleanExit`, and TP-0419 skill correlation live in
 * `kind-session.mjs`; this module translates only Claude's stream-json dialect.
 *
 * The adapter never uses `--bare`: it would skip skill discovery, including the
 * model-invocable `meerkat-chat` console a human uses.
 */

import { ROLE_LANE, SUPPLEMENT_FAILURE_REASON } from "../../foundation/board-vocabulary.mjs";
import { UNKNOWN_VALUE } from "../../foundation/constants.mjs";
import { isValidModelId } from "../../foundation/llm-routing.mjs";
import { readOnlyDeniedTools } from "../../foundation/role-tools.mjs";
import { CAPABILITY_REASON, RESUME_VERDICT } from "../adapter-capabilities.mjs";
import {
  composeRoleSystemPrompt,
  createPerSessionAdapter,
  interruptWithSignal,
} from "../kind-session.mjs";

/**
 * The argv for one Claude resident session.
 *
 * Every lane runs with permissions bypassed; read-only lanes (director and
 * reviewer) deny their write tools via `--disallowedTools`.
 *
 * @param {{opts?: object, sessionId?: string|null, role?: string, skillPath?: string|null,
 *   systemPrompt?: string|null}} input
 * @returns {string[]}
 */
export function sessionArgs(input = {}) {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "bypassPermissions",
  ];
  const denied = readOnlyDeniedTools(String(input.role ?? ROLE_LANE.WORKER), "claude");
  if (denied !== null) args.push("--disallowedTools", denied);
  if (typeof input.model === "string" && isValidModelId(input.model.trim())) {
    args.push("--model", input.model.trim());
  }
  if (input.sessionId !== undefined && input.sessionId !== null && input.sessionId !== "") {
    args.push("--resume", String(input.sessionId));
  }
  const inlineText =
    input.composedPrompt !== undefined
      ? input.composedPrompt
      : composeRoleSystemPrompt({
          skillPath: input.skillPath ?? null,
          systemPrompt: input.systemPrompt ?? null,
        }).inlineText;
  if (inlineText !== null) {
    args.push("--append-system-prompt", inlineText);
  }
  return args;
}

/** @param {object} event */
function assistantText(event) {
  const content = event?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

/** The subagent a stream event belongs to, or null for the main conversation. */
function subagentIdOf(event) {
  const id = event?.parent_tool_use_id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** The skill name a slash command expands to: `/meerkat-cli`, `/plugin:meerkat-cli`. */
function slashNameOf(raw) {
  if (typeof raw !== "string") return "";
  const token = raw.trim().replace(/^\/+/, "").split(/\s+/)[0] ?? "";
  const name = token.includes(":") ? token.slice(token.lastIndexOf(":") + 1) : token;
  return name.trim();
}

/** Every `<command-name>/name</command-name>` marker in a user text block. */
function slashFromText(text, onCommand) {
  for (const match of text.matchAll(/<command-name>\s*([^<]*?)\s*<\/command-name>/g)) {
    onCommand(match[1]);
  }
}

/** The error name for a `result` the CLI marked `is_error`. */
function resultError(event) {
  const named = String(event?.subtype ?? "");
  if (named !== "" && named !== "success") return named;
  return named === "success" ? "is_error with subtype success" : "error";
}

/** A non-negative finite counter, rounded; anything else is `0` here. */
function counter(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

/**
 * The cumulative usage a `result` carries (TP-0417 · P2, TP-0480).
 *
 * @param {object} event a `result` line of the stream-json output
 * @returns {{models: string[], tokens: {input: number, output: number, cacheRead: number, cacheWrite: number}, costUsd: number|null}|null}
 */
export function usageFromResult(event) {
  if (event === null || typeof event !== "object" || event.type !== "result") return null;
  const modelUsage = event.modelUsage;
  if (modelUsage === null || typeof modelUsage !== "object" || Array.isArray(modelUsage)) return null;
  const entries = Object.entries(modelUsage).filter(
    ([name, usage]) => name !== "" && usage !== null && typeof usage === "object" && !Array.isArray(usage),
  );
  if (entries.length === 0) return null;

  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let costSum = 0;
  let costSeen = false;
  for (const [, usage] of entries) {
    tokens.input += counter(usage.inputTokens);
    tokens.output += counter(usage.outputTokens);
    tokens.cacheRead += counter(usage.cacheReadInputTokens);
    tokens.cacheWrite += counter(usage.cacheCreationInputTokens);
    if (typeof usage.costUSD === "number" && Number.isFinite(usage.costUSD) && usage.costUSD >= 0) {
      costSum += usage.costUSD;
      costSeen = true;
    }
  }

  const topCost = event.total_cost_usd;
  const costUsd =
    typeof topCost === "number" && Number.isFinite(topCost) && topCost >= 0
      ? topCost
      : costSeen
        ? costSum
        : null;

  const models = entries
    .slice()
    .sort(
      (a, b) =>
        counter(b[1].outputTokens) - counter(a[1].outputTokens) ||
        counter(b[1].inputTokens) - counter(a[1].inputTokens) ||
        a[0].localeCompare(b[0]),
    )
    .map(([name]) => name);

  return { models, tokens, costUsd };
}

function noteToolUses(event, ctx) {
  const content = event?.message?.content;
  if (!Array.isArray(content)) return;
  const via = subagentIdOf(event) === null ? "main" : "subagent";
  for (const block of content) {
    if (block?.type !== "tool_use") continue;
    const toolId = typeof block.id === "string" && block.id !== "" ? block.id : null;
    ctx.recordToolCall?.(toolId);
    if (toolId === null) continue;
    const toolCmd =
      typeof block.input?.command === "string"
        ? block.input.command
        : typeof block.input?.file_path === "string"
          ? block.input.file_path
          : typeof block.input?.description === "string"
            ? block.input.description
            : null;
    ctx.toolStart(toolId, block.name, { command: toolCmd });
    if (block.input?.run_in_background === true) {
      const cmd =
        typeof block.input?.command === "string"
          ? block.input.command
          : typeof block.input?.description === "string"
            ? block.input.description
            : null;
      ctx.markBackgroundTaskStart?.(toolId, { name: block.name ?? "tool", command: cmd });
    }
    if (block.name === "TaskStop" || block.name === "BashOutput" || block.name === "TaskOutput") {
      const targetId =
        typeof block.input?.task_id === "string"
          ? block.input.task_id
          : typeof block.input?.bash_id === "string"
            ? block.input.bash_id
            : null;
      if (targetId !== null) {
        ctx.state.pendingBgCheck ??= new Map();
        ctx.state.pendingBgCheck.set(toolId, { name: block.name, targetId });
      }
    }
    if (block.name === "Skill") {
      const name = typeof block.input?.skill === "string" ? block.input.skill.trim() : "";
      if (name !== "") ctx.skills.beginTool(block.id, { kind: "skill-tool", name, via });
      continue;
    }
    if (block.name === "Read") {
      const partial = block.input?.offset !== undefined || block.input?.limit !== undefined;
      ctx.skills.beginTool(block.id, {
        kind: "file-read",
        filePath: block.input?.file_path,
        partial,
        via,
      });
      continue;
    }
    if (block.name === "Bash" && typeof block.input?.command === "string") {
      ctx.skills.beginTool(block.id, { kind: "shell", cmd: block.input.command, via });
    }
  }
}

const TERMINAL_BG_STATUS_RE = /^(?:completed|failed|stopped|killed|error|canceled|cancelled)$/i;

function noteUserEvidence(event, ctx) {
  const seen = new Set();
  const slash = (raw) => {
    const name = slashNameOf(raw);
    if (name === "" || seen.has(name)) return;
    seen.add(name);
    ctx.skills.recordSlash(name, { via: "main" });
  };
  const commandName = event?.toolUseResult?.commandName;
  if (typeof commandName === "string") slash(commandName);

  const content = event?.message?.content;
  if (typeof content === "string") {
    slashFromText(content, slash);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
      let exitCode = null;
      const rawExit =
        event?.toolUseResult?.exitCode ??
        event?.toolUseResult?.exit_code ??
        event?.toolUseResult?.returnCode;
      if (typeof rawExit === "number" && Number.isFinite(rawExit)) {
        exitCode = Math.trunc(rawExit);
      } else {
        const resultText =
          typeof block.content === "string"
            ? block.content
            : Array.isArray(block.content)
              ? block.content
                  .filter((part) => part?.type === "text" && typeof part.text === "string")
                  .map((part) => part.text)
                  .join("\n")
              : "";
        const exitMatch = /(?:^|\n)Exit code\s+(\d+)\b/i.exec(resultText);
        if (exitMatch !== null) {
          exitCode = Number.parseInt(exitMatch[1], 10);
        } else if (block.is_error !== true && event?.toolUseResult !== undefined) {
          exitCode = 0;
        }
      }
      ctx.toolEnd(block.tool_use_id, { exitCode, isError: block.is_error === true });
      ctx.skills.completeTool(block.tool_use_id, { ok: block.is_error !== true });
      const bgId =
        typeof event?.toolUseResult?.backgroundTaskId === "string"
          ? event.toolUseResult.backgroundTaskId
          : typeof event?.toolUseResult?.shellId === "string"
            ? event.toolUseResult.shellId
            : typeof event?.toolUseResult?.task_id === "string"
              ? event.toolUseResult.task_id
              : null;
      if (bgId !== null) {
        ctx.state.bgAlias ??= new Map();
        ctx.state.bgAlias.set(bgId, block.tool_use_id);
      }
      const bgCheck = ctx.state.pendingBgCheck?.get(block.tool_use_id);
      if (bgCheck !== undefined) {
        ctx.state.pendingBgCheck.delete(block.tool_use_id);
        const status = String(event?.toolUseResult?.status ?? "").toLowerCase();
        const resolved = ctx.state.bgAlias?.get(bgCheck.targetId) ?? bgCheck.targetId;
        if (bgCheck.name === "TaskStop" || TERMINAL_BG_STATUS_RE.test(status)) {
          ctx.markBackgroundTaskEnd?.(resolved);
          ctx.markBackgroundTaskEnd?.(bgCheck.targetId);
        }
      }
    } else if (block?.type === "text" && typeof block.text === "string") {
      slashFromText(block.text, slash);
    }
  }
}

const CLAUDE_SUPPLEMENT_SETTLE_GRACE_MS = 250;

function clearSettleGrace(state) {
  if (state?.settleTimer !== null && state?.settleTimer !== undefined) {
    clearTimeout(state.settleTimer);
    state.settleTimer = null;
  }
}

function noteFollowUpAfterDeferredResult(ctx) {
  if (ctx.state.deferredResult === null) return;
  clearSettleGrace(ctx.state);
  ctx.state.deferredResult = null;
  if (ctx.state.pendingSupplements > 0) {
    ctx.state.pendingSupplements -= 1;
  }
}

function finalizeResult(event, ctx) {
  clearSettleGrace(ctx.state);
  ctx.state.deferredResult = null;
  ctx.state.pendingSupplements = 0;
  const parts = ctx.state.accumulatedResults;
  ctx.state.accumulatedResults = [];
  if (typeof event?.result === "string" && event.result !== "") {
    parts.push(event.result);
  }
  const combinedResult =
    parts.length > 0 ? parts.join("\n\n") : (event?.result ?? null);
  ctx.markTerminalObserved();
  ctx.finish({
    ok: event.is_error !== true,
    terminal: true,
    result: combinedResult,
    error: event.is_error === true ? resultError(event) : null,
  });
}

const claudePool = createPerSessionAdapter({
  actorKind: "claude",
  defaultBin: "claude",
  args: sessionArgs,
  initState: () => ({
    runtimeVersion: null,
    pendingSupplements: 0,
    accumulatedResults: [],
    deferredResult: null,
    settleTimer: null,
  }),
  capabilities: {
    terminalObserved: true,
    resumeRejected: true,
    async supplement(input, ctx) {
      if (ctx.closed || ctx.exited || !ctx.inFlight) {
        return { ok: false, retryable: false, reason: SUPPLEMENT_FAILURE_REASON.SESSION_CLOSED };
      }
      const text = typeof input === "string" ? input : String(input?.text ?? input?.body ?? "");
      try {
        ctx.writeJson({
          type: "user",
          message: { role: "user", content: text },
          parent_tool_use_id: null,
        });
        ctx.state.pendingSupplements += 1;
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          retryable: false,
          reason: SUPPLEMENT_FAILURE_REASON.SESSION_CLOSED,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  },
  interrupt: interruptWithSignal,

  send(prompt, ctx) {
    clearSettleGrace(ctx.state);
    ctx.state.pendingSupplements = 0;
    ctx.state.accumulatedResults = [];
    ctx.state.deferredResult = null;
    try {
      ctx.writeJson({
        type: "user",
        message: { role: "user", content: String(prompt) },
        parent_tool_use_id: null,
      });
    } catch (err) {
      ctx.finish({ ok: false, error: `session stdin closed: ${err?.message ?? String(err)}` });
    }
  },

  onClosed(ctx) {
    clearSettleGrace(ctx.state);
    ctx.state.deferredResult = null;
    ctx.state.pendingSupplements = 0;
    ctx.state.accumulatedResults = [];
  },

  onLine(event, ctx) {
    if (typeof event?.session_id === "string" && event.session_id !== "") {
      ctx.learnSessionId(event.session_id);
      if (ctx.resumeId !== null) {
        if (event.session_id === ctx.resumeId) {
          ctx.recordResumeVerdict(RESUME_VERDICT.NOT_REJECTED, CAPABILITY_REASON.RESUME_CONFIRMED);
        } else {
          ctx.recordResumeVerdict(
            RESUME_VERDICT.REJECTED,
            CAPABILITY_REASON.RESUME_SESSION_ID_MISMATCH,
          );
        }
      }
    }
    if (event.type === "system" && event.subtype === "init") {
      if (typeof event.claude_code_version === "string" && event.claude_code_version !== "") {
        ctx.state.runtimeVersion = event.claude_code_version;
      }
      ctx.emit({
        type: "init",
        cwd: ctx.cwd,
        ...(typeof event.model === "string" && event.model !== "" ? { model: event.model } : {}),
        ...(ctx.state.runtimeVersion === null ? {} : { runtimeVersion: ctx.state.runtimeVersion }),
      });
      return;
    }
    if (event.type === "system" && (event.subtype === "task_notification" || event.subtype === "task_completed")) {
      const status = String(event.status ?? "").toLowerCase();
      if (TERMINAL_BG_STATUS_RE.test(status) || event.subtype === "task_completed") {
        const rawId =
          typeof event.task_id === "string" && event.task_id !== ""
            ? event.task_id
            : typeof event.tool_use_id === "string" && event.tool_use_id !== ""
              ? event.tool_use_id
              : "*";
        const mapped = ctx.state.bgAlias?.get(rawId) ?? rawId;
        ctx.markBackgroundTaskEnd?.(mapped);
        if (mapped !== rawId) ctx.markBackgroundTaskEnd?.(rawId);
      }
      return;
    }
    if (event.type === "assistant") {
      noteFollowUpAfterDeferredResult(ctx);
      noteToolUses(event, ctx);
      const full = assistantText(event);
      if (full.trim() !== "") ctx.recordAssistantText?.(full);
      ctx.emit({
        type: "assistant",
        text: full.slice(0, 500),
        ...(full.length > 500 ? { fullText: full.slice(0, 8_000) } : {}),
      });
      return;
    }
    if (event.type === "user") {
      noteFollowUpAfterDeferredResult(ctx);
      ctx.activity("user");
      noteUserEvidence(event, ctx);
      return;
    }
    if (event.type === "result") {
      const usage = usageFromResult(event);
      if (usage !== null) {
        ctx.emit({
          type: "usage",
          models: usage.models,
          tokens: usage.tokens,
          costUsd: usage.costUsd,
          cumulative: true,
          tokenSource: "runtime-report",
          ...(ctx.state.runtimeVersion === null ? {} : { runtimeVersion: ctx.state.runtimeVersion }),
        });
      }
      ctx.emit({ type: "result", result: event });

      if (event.is_error === true || ctx.state.pendingSupplements <= 0) {
        finalizeResult(event, ctx);
        return;
      }

      // If a previous result was already deferred and another result arrives
      // directly (paired results without intermediate assistant frame), absorb
      // the previous one and decrement pendingSupplements.
      if (ctx.state.deferredResult !== null) {
        clearSettleGrace(ctx.state);
        ctx.state.deferredResult = null;
        ctx.state.pendingSupplements = Math.max(0, ctx.state.pendingSupplements - 1);
        if (ctx.state.pendingSupplements <= 0) {
          finalizeResult(event, ctx);
          return;
        }
      }

      if (typeof event.result === "string" && event.result !== "") {
        ctx.state.accumulatedResults.push(event.result);
      }
      ctx.state.deferredResult = event;
      const graceMs = Number.isFinite(Number(ctx.opts?.claudeSupplementSettleGraceMs))
        ? Math.max(0, Number(ctx.opts.claudeSupplementSettleGraceMs))
        : CLAUDE_SUPPLEMENT_SETTLE_GRACE_MS;
      ctx.state.settleTimer = setTimeout(() => {
        ctx.state.settleTimer = null;
        const deferred = ctx.state.deferredResult;
        if (deferred === null || ctx.closed || !ctx.inFlight) return;
        // Single merged result: no follow-up turn started within the grace window.
        // Pop the last entry we just pushed so finalizeResult does not duplicate it.
        if (typeof deferred.result === "string" && deferred.result !== "") {
          ctx.state.accumulatedResults.pop();
        }
        finalizeResult(deferred, ctx);
      }, graceMs);
      ctx.state.settleTimer.unref?.();
      return;
    }
    ctx.emit({
      type: "event",
      eventType: event.type ?? UNKNOWN_VALUE,
      subtype: event.subtype ?? null,
    });
  },
});

export function createClaudePool(input) {
  return claudePool(input);
}
