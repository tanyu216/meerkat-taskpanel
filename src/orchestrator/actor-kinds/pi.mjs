/**
 * Pi's resident session adapter.
 *
 * One `pi --mode rpc` process owns one conversation, launched in the session's
 * cwd. The protocol is LF-delimited JSONL: a command carries an `id` and gets a
 * `response`; progress arrives as events (`agent_start`, `message_*`, `turn_end`),
 * and **`agent_settled`** is the turn-finished signal (`agent_end` is the end of
 * an agent run, not of the prompt queue).
 *
 * Resume uses `--session-id <id>`; `get_state` is where the id comes from when Pi
 * created the conversation.
 *
 * Verified against pi 1.0.4 (`--mode rpc`).
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";

import { ROLE_LANE } from "../../foundation/board-vocabulary.mjs";
import { UNKNOWN_VALUE } from "../../foundation/constants.mjs";
import { readOnlyDeniedTools } from "../../foundation/role-tools.mjs";
import { lineSplitter, writeJsonLine } from "../kind-session.mjs";
import { isSkillDocumentPath, skillDocumentPathsInCommand } from "../skill-catalog.mjs";

/**
 * The argv for one Pi resident session.
 *
 * `--approve` trusts project-local files; Pi has no sandbox of its own, so the
 * process always carries the user's OS permissions. With no `--tools` the
 * session gets Pi's whole builtin set; the read-only lanes drop their write
 * tools with `--exclude-tools`.
 *
 * @param {{opts?: object, role?: string, sessionId?: string|null, skillPath?: string|null,
 *   systemPrompt?: string|null}} input
 * @returns {string[]}
 */
export function sessionArgs(input = {}) {
  const args = ["--mode", "rpc"];
  if (input.sessionId !== undefined && input.sessionId !== null && input.sessionId !== "") {
    args.push("--session-id", String(input.sessionId));
  }
  // Pi has no `/<skill>` message expansion. `--append-system-prompt` reads a
  // file when the argument is an existing path, so the role entry becomes part
  // of the system prompt for the life of the process.
  if (typeof input.skillPath === "string" && input.skillPath !== "" && existsSync(input.skillPath)) {
    args.push(
      "--append-system-prompt",
      `Skill directory: ${dirname(input.skillPath)}.\n` +
        "Relative paths in this skill resolve against that directory.",
      "--append-system-prompt",
      input.skillPath,
    );
  }
  // The card's context is a system prompt from the first turn, so a lost opener
  // turn cannot leave the agent without the card, plan, flags or board rules.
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

/**
 * A finalized assistant message's usage → the normalized telemetry event
 * (plan §4.3).
 *
 * Pi reports **per message**, so the event is not cumulative and the pool
 * accumulates it. `cost.total` is the runtime's price-table estimate. The
 * message also names its `provider`; the telemetry wire has no provider field
 * (plan §7.1), so the model set is the LLM identity and the provider is not
 * stored.
 *
 * @param {object} message the `message_end` payload
 * @param {string|null} sessionId
 * @returns {object|null}
 */
function usageEvent(message, sessionId) {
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
    sessionId,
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

class PiSession {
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
    this.resumeMismatch = false;
    this.sawSettled = false;
    // The last model announced on a finalized message, so one message stream
    // reports each distinct model once (TP-0416).
    this.reportedModel = null;
    // The finalized messages whose usage was already counted; Pi can repeat a
    // message (plan §4.3.2). Absent ids are not deduped — nothing identifies them.
    this.seenUsageIds = new Set();
    this.log = input.log;
    this.onEvent = input.onEvent ?? null;
    this.closed = false;
    this.current = null;
    this.text = "";
    this.nextId = 1;
    this.pending = new Map();
    // TP-0419 — one entry per `tool_execution_start`, resolved by its
    // `tool_execution_end`: a failed tool call is not a skill load.
    this.pendingTools = new Map();
    // TP-0567 — `agentEnv` overrides the kind environment last with the lane's
    // own identity (the row's agent as TASKCTL_AGENT); TP_NODE stays the
    // process's, whatever the lane carries.
    this.child = spawn(input.bin ?? "pi", sessionArgs(input), {
      cwd: this.cwd,
      env: { ...(input.env ?? process.env), ...(input.agentEnv ?? {}), TP_NODE: process.execPath },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", lineSplitter((line) => this.handleLine(line)));
    this.child.stderr.on("data", lineSplitter((line) => this.log(`pi[${this.cwd}] ${line}`)));
    this.child.on("error", (err) => {
      this.log(`pi[${this.cwd}] spawn error: ${err.message}`, {
        level: "error",
        event: "turn_spawn_failed",
      });
      this.finish({
        ok: false,
        resumeFailed: this.resumeId !== null && !this.sawSettled,
        error: `spawn error: ${err.message}`,
      });
      this.closed = true;
    });
    this.child.on("exit", (code, signal) => {
      this.closed = true;
      this.finish({
        ok: false,
        resumeFailed: this.resumeId !== null && !this.sawSettled,
        error: `pi exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      });
    });
    this.fetchState();
  }

  get pid() {
    return this.child.pid ?? null;
  }

  /**
   * Ask Pi for the conversation id it created. A failure is not fatal.
   *
   * The id is learned in `handleLine`, on the response line itself — not in a
   * `.then`. A pipe can deliver that response and `agent_settled` in one chunk,
   * and the adapter reads the lines synchronously; a microtask would run only
   * after the turn had already settled with `sessionId: null`.
   */
  fetchState() {
    this.command("get_state").catch(() => {});
  }

  /** @param {object} data */
  learnSessionId(data) {
    const id = data?.sessionId ?? data?.session_id ?? null;
    if (typeof id !== "string" || id === "" || id === this.sessionId) return;
    this.sessionId = id;
    if (this.resumeId !== null && id !== this.resumeId) this.resumeMismatch = true;
    this.onEvent?.({ type: "init", sessionId: id, cwd: this.cwd });
  }

  /** @param {string} type @param {object} [params] */
  command(type, params = {}) {
    if (this.closed) return Promise.reject(new Error("session is closed"));
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { type, resolve, reject });
      try {
        writeJsonLine(this.child.stdin, { id, type, ...params });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** @param {string} line */
  handleLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      this.log(`pi[${this.cwd}] non-JSON output: ${line.slice(0, 200)}`);
      return;
    }
    if (event.type === "response" && event.id !== undefined) {
      const entry = this.pending.get(String(event.id));
      if (entry === undefined) return;
      this.pending.delete(String(event.id));
      if (event.success === false) {
        entry.reject(new Error(String(event.error ?? "pi command failed")));
      } else {
        const data = event.data ?? {};
        if (entry.type === "get_state") this.learnSessionId(data);
        entry.resolve(data);
      }
      return;
    }
    // An extension asking for confirmation: approve, so an unattended turn never
    // stalls on a prompt. Pi has no sandbox; this is not a permission boundary.
    if (/extension_ui_request/i.test(String(event.type ?? "")) && event.id !== undefined) {
      try {
        writeJsonLine(this.child.stdin, { type: "extension_ui_response", id: event.id, confirmed: true });
      } catch {
        // The session is going away.
      }
      return;
    }
    if (event.type === "tool_execution_start") {
      const id = event.toolCallId;
      if (typeof id === "string" && id !== "") {
        this.pendingTools.set(id, { toolName: String(event.toolName ?? ""), args: event.args ?? {} });
      }
      return;
    }
    if (event.type === "tool_execution_end") {
      this.noteToolEnd(event);
      return;
    }
    if (event.type === "message_end") {
      const message = event.message ?? {};
      const text = assistantText(message);
      if (text !== "") this.text += text;
      // A user turn is where Pi's `/skill:name` command expands (plan §3.5).
      if (event.message?.role === "user") this.noteUserMessage(event.message);
      // TP-0416 — Pi reports the model on each finalized message, not on
      // `get_state`; the first distinct one is the session's model (plan §4.3).
      const model = message.model;
      if (typeof model === "string" && model !== "" && model !== this.reportedModel) {
        this.reportedModel = model;
        this.onEvent?.({ type: "model", sessionId: this.sessionId, model });
      }
      // TP-0418 — only a finalized assistant message carries usage; the system
      // prompt (which may list the available skills) and tool results do not, so
      // the listing never becomes a token or skill entry (plan §3.5, §4.3).
      if (message.role === "assistant") {
        const usage = usageEvent(message, this.sessionId);
        if (usage !== null) {
          const id = typeof message.responseId === "string" && message.responseId !== "" ? message.responseId : null;
          if (id !== null) {
            if (this.seenUsageIds.has(id)) return;
            this.seenUsageIds.add(id);
          }
          this.onEvent?.(usage);
        }
      }
      return;
    }
    if (event.type === "agent_settled") {
      this.sawSettled = true;
      this.finish({ ok: true, result: this.text });
      return;
    }
    this.onEvent?.({
      type: "event",
      sessionId: this.sessionId,
      eventType: event.type ?? UNKNOWN_VALUE,
    });
  }

  /**
   * One finished tool execution as skill evidence (plan §3.5).
   *
   * Pi reports `tool_execution_end` with the tool's name, args and `isError`,
   * so the correlation is structural: a failed `read`/`bash` is not a load. A
   * `read` of a `SKILL.md` (an offset/limit is a partial read, still a load)
   * and a `bash` `cat`/`sed`/`head` of one are the two file sources. A
   * `grep`/`find` that only names the path never passes the reader test.
   *
   * @param {object} event
   */
  noteToolEnd(event) {
    const id = event.toolCallId;
    if (typeof id !== "string") return;
    const pending = this.pendingTools.get(id);
    if (pending === undefined) return;
    this.pendingTools.delete(id);
    if (event.isError === true) return;
    const toolName = String(event.toolName ?? pending.toolName ?? "").toLowerCase();
    const args = event.args ?? pending.args ?? {};
    const via = "main";
    if (toolName === "read") {
      const path = args.path ?? args.file_path;
      if (!isSkillDocumentPath(path)) return;
      const partial = args.offset !== undefined || args.limit !== undefined;
      this.onEvent?.({
        type: "skill",
        sessionId: this.sessionId,
        source: "file-read",
        path,
        ...(partial === true ? { partial: true } : {}),
        via,
      });
      return;
    }
    if (toolName === "bash" && typeof args.command === "string") {
      for (const path of skillDocumentPathsInCommand(args.command)) {
        this.onEvent?.({ type: "skill", sessionId: this.sessionId, source: "file-read", path, via });
      }
    }
  }

  /**
   * A user turn that starts with Pi's `/skill:name` command.
   *
   * Pi advertises available skills in the system prompt; that listing is
   * availability, not a load, and it never reaches this handler. Only an
   * explicit user command is evidence.
   *
   * @param {object} message
   */
  noteUserMessage(message) {
    const content = message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n")
          : "";
    const match = /^\s*\/skill:([A-Za-z0-9._:-]+)/.exec(text);
    if (match === null) return;
    this.onEvent?.({ type: "skill", sessionId: this.sessionId, source: "slash", name: match[1], via: "main" });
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
    const timeoutMs = Number(options.timeoutMs);
    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
    this.text = "";
    this.sawSettled = false;
    // A tool call from an interrupted turn must not be credited to this one.
    this.pendingTools.clear();
    return new Promise((resolve) => {
      const timer = bounded
        ? setTimeout(() => {
            this.finish({ ok: false, timedOut: true, error: `turn timed out after ${timeoutMs}ms` });
            this.interrupt().catch(() => {});
          }, timeoutMs)
        : null;
      this.current = { resolve, timer };
      this.command("prompt", { message: String(prompt) }).catch((err) => {
        this.finish({ ok: false, error: err.message });
      });
    });
  }

  async interrupt() {
    if (this.closed) return;
    try {
      await this.command("abort");
    } catch {
      // Already settled.
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.finish({ ok: false, error: "session is closed" });
    try {
      this.child.stdin.end();
    } catch {
      // Already closed.
    }
    try {
      this.child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

/**
 * @param {{opts: object, log: (line: string) => void, bin?: string,
 *   onEvent?: (event: object) => void, home?: string}} input
 */
export function createPiPool(input) {
  const sessions = new Set();
  return {
    actorKind: "pi",
    /**
     * @param {{cwd: string, sessionId?: string|null, role?: string, skillPath?: string|null,
     *   systemPrompt?: string|null, agentEnv?: object|null}} options
     */
    openSession(options) {
      const session = new PiSession({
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
