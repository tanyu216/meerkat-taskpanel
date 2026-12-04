/**
 * Claude Code's resident session adapter.
 *
 * One `claude -p --input-format stream-json --output-format stream-json` process
 * owns one conversation. The process stays alive between turns; `send()` writes
 * one user message and waits for that turn's `result` event. A card session is
 * opened with `cwd = target_dir`, so the card's own work happens in its
 * worktree; a subagent it spawns takes no `cwd` and is not a supervisor session.
 *
 * The adapter never uses `--bare`: it would skip skill discovery, including the
 * model-invocable `meerkat-chat` console a human uses.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";

import { ROLE_LANE } from "../../foundation/board-vocabulary.mjs";
import { UNKNOWN_VALUE } from "../../foundation/constants.mjs";
import { readOnlyDeniedTools } from "../../foundation/role-tools.mjs";
import { lineSplitter, writeJsonLine } from "../kind-session.mjs";
import { isSkillDocumentPath, skillDocumentPathsInCommand } from "../skill-catalog.mjs";

/**
 * The argv for one Claude resident session.
 *
 * Every lane runs with permissions bypassed: a supervisor turn is unattended and
 * the operator asked for the full tool set. The read-only lanes — director and
 * reviewer — are the exception: their write tools are denied. A deny rule is
 * enforced even under `bypassPermissions`, where an allow list would be inert.
 *
 * @param {{opts: object, sessionId?: string|null, role?: string, skillPath?: string|null,
 *   systemPrompt?: string|null}} input
 * @returns {string[]}
 */
export function sessionArgs(input) {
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
  if (input.sessionId !== undefined && input.sessionId !== null && input.sessionId !== "") {
    args.push("--resume", String(input.sessionId));
  }
  // The role skill is loaded at open, not by a `/<skill>` turn: the CLI takes a
  // string here (it does not read a file), so the entry is read and shipped with
  // the directory note that keeps its relative `references/...` resolvable from
  // the card's cwd. The card's own context follows in the same value — the CLI
  // documents one `<prompt>`, so a second flag could silently replace this one.
  const systemParts = [];
  if (typeof input.skillPath === "string" && input.skillPath !== "") {
    try {
      const body = readFileSync(input.skillPath, "utf8");
      systemParts.push(
        `Skill directory: ${dirname(input.skillPath)}.\n` +
          "Relative paths in this skill resolve against that directory.\n\n" +
          body,
      );
    } catch {
      // A missing skill file contributes nothing; the card context still does.
    }
  }
  if (typeof input.systemPrompt === "string" && input.systemPrompt !== "") {
    systemParts.push(input.systemPrompt);
  }
  if (systemParts.length > 0) {
    args.push("--append-system-prompt", systemParts.join("\n\n"));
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

/**
 * The skill name a slash command expands to: `/meerkat-cli`, `/plugin:meerkat-cli`.
 * Built-in commands (`/help`, `/clear`) are not filtered here — the pool holds
 * the catalog and decides whether the name is a skill.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function slashNameOf(raw) {
  if (typeof raw !== "string") return "";
  const token = raw.trim().replace(/^\/+/, "").split(/\s+/)[0] ?? "";
  const name = token.includes(":") ? token.slice(token.lastIndexOf(":") + 1) : token;
  return name.trim();
}

/**
 * Every `<command-name>/name</command-name>` marker in a user text block.
 * @param {string} text @param {(raw: string) => void} onCommand
 */
function slashFromText(text, onCommand) {
  for (const match of text.matchAll(/<command-name>\s*([^<]*?)\s*<\/command-name>/g)) {
    onCommand(match[1]);
  }
}

/**
 * The error name for a `result` the CLI marked `is_error`.
 *
 * `subtype` names the failure (`error_during_execution`, `error_max_turns`), but
 * the CLI also reports an API-level failure as `is_error: true` with
 * `subtype: "success"`. Taking that at face value wrote the literal `success`
 * into every failure line (TP-0291 leftovers L2), so a subtype that names no
 * error yields an explicit marker instead.
 *
 * @param {object} event
 * @returns {string}
 */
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
 * The cumulative usage a `result` carries — the one reading this adapter
 * publishes (TP-0417 · P2, plan §4.1, §6.1; criterion revised by TP-0480).
 *
 * `modelUsage` and `total_cost_usd` are **running totals for the whole
 * conversation**, including subagents and compaction; `result.usage` is only
 * that turn's main loop, and summing `assistant.message.usage` overcounts
 * (measured 2.65× on input). So the pool reads this latest cumulative snapshot
 * and replaces its counters — it never adds readings up.
 *
 * **Every terminal `result` that structurally carries `modelUsage` is a
 * reading.** `is_error` and a non-`success` `subtype` answer "did the turn
 * succeed", not "is this number a measurement", and the two questions are not
 * the same: the loop's claim-cycle exit SIGINTs a finishing turn, and the CLI
 * still writes (measured on 2026-11-25)
 *
 *   {"type":"result","subtype":"error_during_execution","is_error":true,
 *    "total_cost_usd":0.1059,
 *    "modelUsage":{"deepseek-flash[1m]":{"inputTokens":20605,"outputTokens":118,
 *      "cacheReadInputTokens":0,"cacheCreationInputTokens":0}}}
 *
 * whose cumulative counters are real for the whole conversation. Refusing it
 * lost the only reading the card would ever get, and the session was forgotten
 * before anything could recover it (TP-0480). The old success-only rule also
 * could not protect a good snapshot anyway: an error or zeroed resume carries
 * all-zero counters, and whether that may erase the previous value needs the
 * previous value — a decision only the pool holds (`applyUsageEvent`). So the
 * adapter rejects **only structurally** (not a `result`, no usable
 * `modelUsage`) and hands every reading over; the pool's all-zero cumulative
 * guard decides credibility.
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
  // The top-level figure is the SDK's own total; the per-model sum is the
  // fallback for a runtime that omits it. `null` when neither exists — an
  // unknown cost is not a free one.
  const topCost = event.total_cost_usd;
  const costUsd =
    typeof topCost === "number" && Number.isFinite(topCost) && topCost >= 0
      ? topCost
      : costSeen
        ? costSum
        : null;

  // A set, not a singleton: the primary is the model with the largest
  // output-token share (plan §3.4).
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

/** Poll a predicate without a dependency. */
function waitFor(predicate, timeoutMs, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (predicate()) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

class ClaudeSession {
  /**
   * @param {{opts: object, cwd: string, sessionId?: string|null, role?: string,
   *   skillPath?: string|null, systemPrompt?: string|null,
   *   agentEnv?: object|null, bin?: string,
   *   log: (line: string) => void, onEvent?: (event: object) => void}} input
   */
  constructor(input) {
    this.opts = input.opts;
    this.cwd = input.cwd;
    this.role = input.role ?? ROLE_LANE.WORKER;
    this.sessionId = input.sessionId ?? null;
    this.resumeId = input.sessionId ?? null;
    this.sawResult = false;
    this.resumeMismatch = false;
    // The runtime build, learned from `init`; names the resume caveat's floor.
    this.runtimeVersion = null;
    this.log = input.log;
    this.onEvent = input.onEvent ?? null;
    this.closed = false;
    this.current = null;
    // TP-0419 — assistant `tool_use` blocks awaiting their user `tool_result`.
    // A failed call is not a load, so the evidence is emitted only when the
    // correlated result is not an error, and never from prose or a tool list.
    this.pendingTools = new Map();
    // The session's own kind environment: its shim directory leads PATH and
    // TASKCTL_ACTOR_KIND is pinned, so a codex worker spawned by a claude
    // supervisor still writes as codex. `agentEnv` (TP-0567) overrides it last
    // with the lane's own identity — the row's agent as TASKCTL_AGENT — while
    // TP_NODE stays the process's, whatever the lane carries.
    this.child = spawn(input.bin ?? "claude", sessionArgs(input), {
      cwd: this.cwd,
      env: { ...(input.env ?? process.env), ...(input.agentEnv ?? {}), TP_NODE: process.execPath },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", lineSplitter((line) => this.handleLine(line)));
    this.child.stderr.on("data", lineSplitter((line) => this.log(`claude[${this.cwd}] ${line}`)));
    // A child that exits between the turn starting and the prompt write makes
    // the stdin socket emit EPIPE. Without a listener that is an uncaught
    // exception that takes the pool down; it is this turn's failure instead.
    this.child.stdin.on("error", (err) => {
      this.log(`claude[${this.cwd}] stdin error: ${err.message}`);
      this.finish({ ok: false, error: `session stdin closed: ${err.message}` });
    });
    this.child.on("error", (err) => {
      this.log(`claude[${this.cwd}] spawn error: ${err.message}`, {
        level: "error",
        event: "turn_spawn_failed",
      });
      this.finish({
        ok: false,
        resumeFailed: this.resumeId !== null && !this.sawResult,
        error: `spawn error: ${err.message}`,
      });
      this.closed = true;
    });
    this.child.on("exit", (code, signal) => {
      this.closed = true;
      this.finish({
        ok: false,
        resumeFailed: this.resumeId !== null && !this.sawResult,
        error: `claude exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      });
    });
  }

  get pid() {
    return this.child.pid ?? null;
  }

  /** @param {string} line */
  handleLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      this.log(`claude[${this.cwd}] non-JSON output: ${line.slice(0, 200)}`);
      return;
    }
    if (typeof event?.session_id === "string" && event.session_id !== "") {
      this.sessionId = event.session_id;
      if (this.resumeId !== null && this.sessionId !== this.resumeId) this.resumeMismatch = true;
    }
    if (event.type === "system" && event.subtype === "init") {
      // TP-0417 — the runtime build that reports the numbers, kept for the
      // resume caveat (totals are restored from the transcript only on
      // 2.1.277+, plan §3.3/R5).
      if (typeof event.claude_code_version === "string" && event.claude_code_version !== "") {
        this.runtimeVersion = event.claude_code_version;
      }
      // TP-0416 — the runtime's model rides `init`. It is the LLM the session
      // actually runs, which the harness kind (`claude`) is not: a gateway can
      // route it anywhere.
      this.onEvent?.({
        type: "init",
        sessionId: this.sessionId,
        cwd: this.cwd,
        ...(typeof event.model === "string" && event.model !== "" ? { model: event.model } : {}),
        // TP-0480 — the build rides the init so the pool can record it on the
        // board while the turn still runs, not only on a usage event.
        ...(this.runtimeVersion === null ? {} : { runtimeVersion: this.runtimeVersion }),
      });
      return;
    }
    if (event.type === "assistant") {
      this.noteToolUses(event);
      this.onEvent?.({
        type: "assistant",
        sessionId: this.sessionId,
        text: assistantText(event).slice(0, 500),
      });
      return;
    }
    if (event.type === "user") {
      // Tool results live in user messages; a card session spawns no agent (the
      // director lane's lens children are one-shot, ADR 0036), so there is no
      // handle to collect. TP-0419 reads them for skill evidence instead.
      this.noteUserEvidence(event);
      return;
    }
    if (event.type === "result") {
      this.sawResult = true;
      // TP-0417 · P2 — the conversation's cumulative usage, published before
      // the turn settles so the close that follows carries it. TP-0480 — a
      // terminal error result is published too when it carries `modelUsage`:
      // the counters are cumulative and real, and only the pool may judge them.
      const usage = usageFromResult(event);
      if (usage !== null) {
        this.onEvent?.({
          type: "usage",
          sessionId: this.sessionId,
          models: usage.models,
          tokens: usage.tokens,
          costUsd: usage.costUsd,
          cumulative: true,
          tokenSource: "runtime-report",
          ...(this.runtimeVersion === null ? {} : { runtimeVersion: this.runtimeVersion }),
        });
      }
      this.onEvent?.({ type: "result", sessionId: this.sessionId, result: event });
      this.finish({
        ok: event.is_error !== true,
        result: event.result ?? null,
        error: event.is_error === true ? resultError(event) : null,
      });
      return;
    }
    this.onEvent?.({
      type: "event",
      sessionId: this.sessionId,
      eventType: event.type ?? UNKNOWN_VALUE,
      subtype: event.subtype ?? null,
    });
  }

  /**
   * Record the skill evidence an assistant message declares (plan §3.5).
   *
   * Only structured `tool_use` blocks count: the `Skill` tool names a skill, a
   * `Read` of a `SKILL.md` (offset/limit = partial) and a `Bash` reader
   * (`cat`/`sed`/`head`) put a body into the context. A `Grep`/`Glob` that only
   * names a path is not evidence, a prose mention is not read at all, and the
   * `"name":"Skill"` string in the tool definition is never a `tool_use` block.
   * The emitted events wait for their `tool_result`: a failed call is not a
   * load, and the pool does not see one.
   *
   * @param {object} event
   */
  noteToolUses(event) {
    const content = event?.message?.content;
    if (!Array.isArray(content)) return;
    const via = subagentIdOf(event) === null ? "main" : "subagent";
    for (const block of content) {
      if (block?.type !== "tool_use" || typeof block.id !== "string") continue;
      if (block.name === "Skill") {
        const name = typeof block.input?.skill === "string" ? block.input.skill.trim() : "";
        if (name !== "") this.pendingTools.set(block.id, { kind: "skill-tool", name, via });
        continue;
      }
      if (block.name === "Read") {
        const path = block.input?.file_path;
        if (!isSkillDocumentPath(path)) continue;
        const partial = block.input?.offset !== undefined || block.input?.limit !== undefined;
        this.pendingTools.set(block.id, { kind: "file-read", paths: [path], partial, via });
        continue;
      }
      if (block.name === "Bash" && typeof block.input?.command === "string") {
        const paths = skillDocumentPathsInCommand(block.input.command);
        if (paths.length > 0) this.pendingTools.set(block.id, { kind: "file-read", paths, partial: false, via });
      }
    }
  }

  /**
   * Correlate tool results and slash evidence from one user message.
   *
   * A `tool_result` is matched to its assistant `tool_use` by id; `is_error`
   * true drops the observation. A slash command is evidence twice over — the
   * synthetic result's `toolUseResult.commandName` and a `<command-name>` block
   * — so one message emits one event per command. Built-in commands are filtered
   * later against the catalog: no list of built-ins is guessed here.
   *
   * @param {object} event
   */
  noteUserEvidence(event) {
    const seen = new Set();
    const slash = (raw) => {
      const name = slashNameOf(raw);
      if (name === "" || seen.has(name)) return;
      seen.add(name);
      this.onEvent?.({ type: "skill", sessionId: this.sessionId, source: "slash", name, via: "main" });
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
        const pending = this.pendingTools.get(block.tool_use_id);
        if (pending === undefined) continue;
        this.pendingTools.delete(block.tool_use_id);
        if (block.is_error === true) continue;
        this.emitEvidence(pending);
      } else if (block?.type === "text" && typeof block.text === "string") {
        slashFromText(block.text, slash);
      }
    }
  }

  /** @param {{kind: string, name?: string, paths?: string[], partial?: boolean, via: string}} pending */
  emitEvidence(pending) {
    if (pending.kind === "skill-tool") {
      this.onEvent?.({
        type: "skill",
        sessionId: this.sessionId,
        source: "skill-tool",
        name: pending.name,
        via: pending.via,
      });
      return;
    }
    for (const path of pending.paths ?? []) {
      this.onEvent?.({
        type: "skill",
        sessionId: this.sessionId,
        source: "file-read",
        path,
        ...(pending.partial === true ? { partial: true } : {}),
        via: pending.via,
      });
    }
  }

  /** Resolve the in-flight turn exactly once. */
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
   * Send one user message and wait for its `result`.
   *
   * A card turn is unbounded: without `options.timeoutMs` the child runs until
   * it exits on its own. The opener passes its own bound, which is the only
   * caller that arms a timer.
   *
   * @param {string} prompt
   * @param {{timeoutMs?: number}} [options]
   */
  send(prompt, options = {}) {
    if (this.closed) {
      return Promise.resolve({ ok: false, error: "session is closed", sessionId: this.sessionId, cwd: this.cwd });
    }
    if (this.current !== null) {
      return Promise.resolve({ ok: false, error: "a turn is already in flight", sessionId: this.sessionId, cwd: this.cwd });
    }
    const timeoutMs = Number(options.timeoutMs);
    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
    this.sawResult = false;
    // A tool_use from the previous turn whose result never arrived (an
    // interrupted turn) must not be credited to this one.
    this.pendingTools.clear();
    return new Promise((resolve) => {
      const timer = bounded
        ? setTimeout(() => {
            this.finish({ ok: false, timedOut: true, error: `turn timed out after ${timeoutMs}ms` });
            this.interrupt().catch(() => {});
          }, timeoutMs)
        : null;
      this.current = { resolve, timer };
      try {
        writeJsonLine(this.child.stdin, {
          type: "user",
          message: { role: "user", content: String(prompt) },
          parent_tool_use_id: null,
        });
      } catch (err) {
        this.finish({ ok: false, error: `session stdin closed: ${err?.message ?? String(err)}` });
      }
    });
  }

  /** Ask the turn to stop; escalate to SIGTERM if it does not. */
  async interrupt() {
    if (this.closed || this.child.exitCode !== null) return;
    try {
      this.child.kill("SIGINT");
    } catch {
      // Already gone.
    }
    const finished = await waitFor(() => this.current === null || this.closed, 10_000);
    if (!finished && !this.closed) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    }
  }

  /** Close stdin and wait for a clean exit, then hard-stop. */
  async close() {
    if (this.closed) return;
    try {
      this.child.stdin.end();
    } catch {
      // Already closed.
    }
    const exited = await waitFor(() => this.closed, 5_000);
    if (!exited && !this.closed) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
      await waitFor(() => this.closed, 2_000);
    }
  }
}

/**
 * @param {{opts: object, log: (line: string) => void, bin?: string, onEvent?: (event: object) => void}} input
 */
export function createClaudePool(input) {
  const sessions = new Set();
  return {
    actorKind: "claude",
    /**
     * @param {{cwd: string, sessionId?: string|null, role?: string, skillPath?: string|null,
     *   systemPrompt?: string|null, agentEnv?: object|null}} options
     */
    openSession(options) {
      const session = new ClaudeSession({
        opts: input.opts ?? {},
        cwd: options.cwd,
        sessionId: options.sessionId ?? null,
        role: options.role ?? ROLE_LANE.WORKER,
        skillPath: options.skillPath ?? null,
        systemPrompt: options.systemPrompt ?? null,
        agentEnv: options.agentEnv ?? null,
        bin: input.bin,
        env: input.env,
        log: input.log,
        onEvent: input.onEvent,
      });
      sessions.add(session);
      return session;
    },
    async close() {
      await Promise.all([...sessions].map((session) => session.close()));
      sessions.clear();
    },
    get size() {
      return sessions.size;
    },
  };
}
