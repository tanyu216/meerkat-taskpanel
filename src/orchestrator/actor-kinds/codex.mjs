/**
 * Codex's resident session adapter.
 *
 * A `codex app-server --listen stdio://` process serves the threads of **one
 * lane identity**: `thread/start` carries no per-thread env (verified against
 * codex-cli 0.173.0's schema), so the lane's `TASKCTL_AGENT` can only live in
 * the server process's env, and the pool spawns one server per distinct agent
 * (TP-0567). Each session is a **thread** (`thread/start`, or `thread/resume`
 * with the stored thread id), and a turn is `turn/start` → `turn/completed`.
 * The protocol is JSON-RPC 2.0 over LF-delimited stdio; responses carry the
 * request `id`, and progress arrives as notifications.
 *
 * Subagents are **child threads** (`collabAgentToolCall`). The thread carries no
 * per-role tool surface, so a reviewer's one-shot review child (ADR 0019) uses
 * the kind's own mechanism where it exists; the removed ledger no longer tracks
 * child threads, and a review child is one-shot and never resumed.
 *
 * Verified against codex-cli 0.161.0 (`app-server generate-json-schema`).
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import { ROLE_LANE } from "../../foundation/board-vocabulary.mjs";
import { AGENT_ENV } from "../../foundation/constants.mjs";

import { lineSplitter, writeJsonLine } from "../kind-session.mjs";
import { skillDocumentPathsInCommand } from "../skill-catalog.mjs";

const CLIENT_INFO = Object.freeze({ name: "meerkat-taskpanel-loop", version: "1.0.0" });

/**
 * The thread's approval/sandbox posture.
 *
 * A supervisor turn is unattended and runs with the full tool set: approvals
 * off and a full-access sandbox. The project directory is not an isolation
 * boundary. Codex carries no per-role tool surface, so the reviewer's read-only
 * rule stays with its prompt here.
 *
 * @returns {{approvalPolicy: string, sandbox: string}}
 */
export function threadPolicy() {
  return { approvalPolicy: "never", sandbox: "danger-full-access" };
}

/**
 * The resident role skill as developer instructions.
 *
 * Codex has no `/<skill>` message expansion, but `thread/start` (and
 * `thread/resume`) accept `developerInstructions`. Passing the entry file is
 * what makes the role permanent for the session; the directory note keeps the
 * skill's relative `references/...` paths resolvable from the card's cwd.
 *
 * The card's own system prompt is appended after the skill body, exactly as a
 * second system message; a role-less card still carries that prompt alone.
 *
 * @param {string|null|undefined} skillPath
 * @param {string|null|undefined} [systemPrompt]
 * @returns {string|null}
 */
export function skillDeveloperInstructions(skillPath, systemPrompt) {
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
 * `thread/start` params for one session.
 *
 * @param {{opts?: object, cwd: string, developerInstructions?: string|null}} input
 */
export function threadStartParams(input) {
  const params = { cwd: input.cwd, ...threadPolicy() };
  if (typeof input.developerInstructions === "string" && input.developerInstructions !== "") {
    params.developerInstructions = input.developerInstructions;
  }
  return params;
}

/**
 * `thread/resume` params for one stored session.
 *
 * @param {{opts?: object, cwd?: string, threadId: string, developerInstructions?: string|null}} input
 */
export function threadResumeParams(input) {
  const params = { threadId: input.threadId, ...threadPolicy() };
  if (typeof input.cwd === "string" && input.cwd !== "") params.cwd = input.cwd;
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

/**
 * One `TokenUsageBreakdown` → the four telemetry counters (plan §3.3, §4.2).
 *
 * `cachedInputTokens` is the runtime's cached-input counter (`cache_read`);
 * `reasoningOutputTokens` is a breakdown of `outputTokens`, so it is not a fifth
 * counter. A breakdown that reports no counter at all is not worth an event.
 *
 * @param {object|null|undefined} breakdown
 * @returns {{input: number|null, output: number|null, cacheRead: number|null, cacheWrite: number|null}|null}
 */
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
    // A permissions request already granted by the sandbox posture: accept the
    // requested profile verbatim.
    const requested = params?.permissions ?? params?.profile ?? {};
    return { permissions: requested };
  }
  return { decision: "accept" };
}

class CodexSession {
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
    this.threadId = null;
    // The app-server's one model fact (plan §3.4); it rides the usage events so
    // the pool can keep the model set beside the counters.
    this.model = null;
    this.turnId = null;
    this.closed = false;
    this.current = null;
    this.text = "";
    this.developerInstructions = skillDeveloperInstructions(
      input.skillPath ?? null,
      input.systemPrompt ?? null,
    );
    this.ready = this.open(input.sessionId ?? null);
  }

  get pid() {
    return this.pool.pid ?? null;
  }

  async open(resumeId) {
    try {
      const params = resumeId === null
        ? threadStartParams({
            opts: this.opts,
            cwd: this.cwd,
            developerInstructions: this.developerInstructions,
          })
        : threadResumeParams({
            opts: this.opts,
            cwd: this.cwd,
            threadId: resumeId,
            developerInstructions: this.developerInstructions,
          });
      const result = await this.pool.request(resumeId === null ? "thread/start" : "thread/resume", params);
      const thread = result?.thread ?? {};
      this.threadId = String(thread.id ?? resumeId ?? "");
      this.sessionId = String(thread.sessionId ?? thread.id ?? resumeId ?? this.sessionId ?? "");
      if (resumeId !== null && this.threadId !== resumeId) {
        this.resumeMismatch = true;
        this.closed = true;
        return { ok: false, error: `resumed thread id mismatch (${this.threadId} != ${resumeId})` };
      }
      // `Thread.model` is the thread's configured model — not per-turn execution
      // telemetry, but the only model fact the app-server reports (plan §3.4).
      this.model = typeof thread.model === "string" && thread.model !== "" ? thread.model : null;
      this.pool.onEvent?.({
        type: "init",
        sessionId: this.sessionId,
        cwd: this.cwd,
        ...(this.model === null ? {} : { model: this.model }),
      });
      return { ok: true };
    } catch (err) {
      this.closed = true;
      return { ok: false, error: err.message };
    }
  }

  /** @param {object} notification */
  handleNotification(method, params) {
    if (method === "item/started" || method === "item/completed") {
      const item = params?.item ?? {};
      const text = typeof item.text === "string" ? item.text : "";
      if (text !== "") this.text = text;
      // TP-0419 — only the completed item is authoritative, so a command is
      // counted once; a failed command read nothing worth recording.
      if (method === "item/completed") this.noteCommandItem(item);
      return;
    }
    if (method === "item/agentMessage/delta") {
      if (typeof params?.delta === "string") this.text += params.delta;
      return;
    }
    if (method === "error") {
      this.pool.log(`codex[${this.cwd}] error: ${String(params?.message ?? params?.error ?? "").slice(0, 300)}`);
      return;
    }
    if (method === "thread/tokenUsage/updated" && params?.threadId === this.threadId) {
      // `tokenUsage.total` is cumulative for the thread; report it verbatim as a
      // cumulative snapshot so the pool replaces, never adds (plan §4.2.1). The
      // `last` breakdown is that one notification's share and is never summed.
      const tokens = tokenBreakdown(params?.tokenUsage?.total);
      if (tokens !== null) {
        this.pool.onEvent?.({
          type: "usage",
          sessionId: this.sessionId,
          ...(this.model === null ? {} : { models: [this.model] }),
          tokens,
          costUsd: null,
          cumulative: true,
          tokenSource: "runtime-report",
        });
      }
      return;
    }
    if (method === "turn/started" && params?.threadId === this.threadId && typeof params.turn?.id === "string") {
      this.turnId = params.turn.id;
      return;
    }
    if (method === "turn/completed" && params?.threadId === this.threadId) {
      const turn = params.turn ?? {};
      const failed = turn.status === "failed";
      // Optional per the protocol: a cross-check for the loop's own wall clock,
      // never its replacement (plan §4.2.3).
      const runtimeDurationMs = countOrNull(turn.durationMs);
      this.finish({
        ok: !failed,
        result: this.text,
        error: failed ? String(turn.error?.message ?? turn.error ?? "turn failed") : null,
        ...(runtimeDurationMs === null ? {} : { runtimeDurationMs }),
      });
    }
  }

  /**
   * One completed command item as a skill file-read (plan §3.5, §6.5).
   *
   * Codex has no Agent-Skills discovery root and no Skill tool, so the only
   * structural evidence beyond the loop's own `host-inject` is a command that
   * actually read a `SKILL.md` body — `cat`/`sed`/`head`, never a `grep`, `ls`
   * or glob that merely names the path. The evidence is marked
   * `catalog: false` (there is no Codex catalog to resolve through) and keeps
   * the raw path. A failed or declined command is not a load.
   *
   * @param {object} item a `ThreadItem`
   */
  noteCommandItem(item) {
    if (item?.type !== "commandExecution") return;
    const status = String(item.status ?? "");
    if (status === "failed" || status === "declined" || status === "inProgress") return;
    const exitCode = Number(item.exitCode);
    if (Number.isFinite(exitCode) && exitCode !== 0) return;
    if (typeof item.command !== "string") return;
    const cwd = typeof item.cwd === "string" && item.cwd !== "" ? item.cwd : this.cwd;
    for (const path of skillDocumentPathsInCommand(item.command)) {
      this.pool.onEvent?.({
        type: "skill",
        sessionId: this.sessionId,
        source: "file-read",
        path: isAbsolute(path) ? path : resolve(cwd, path),
        catalog: false,
        via: "main",
      });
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
        error: ready.error ?? "thread could not be opened",
        sessionId: this.sessionId,
        cwd: this.cwd,
      };
    }
    const timeoutMs = Number(options.timeoutMs);
    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
    this.text = "";
    return new Promise((resolve) => {
      const timer = bounded
        ? setTimeout(() => {
            this.finish({ ok: false, timedOut: true, error: `turn timed out after ${timeoutMs}ms` });
            this.interrupt().catch(() => {});
          }, timeoutMs)
        : null;
      this.current = { resolve, timer };
      this.pool
        .request("turn/start", turnStartParams({ threadId: this.threadId, prompt }))
        .then((result) => {
          if (typeof result?.turn?.id === "string") this.turnId = result.turn.id;
        })
        .catch((err) => {
          this.finish({ ok: false, error: err.message });
        });
    });
  }

  async interrupt() {
    if (this.closed || this.threadId === null || this.turnId === null) return;
    try {
      await this.pool.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId });
    } catch {
      // Already finished.
    }
  }

  async close() {
    this.closed = true;
    this.finish({ ok: false, error: "session is closed" });
  }
}

/**
 * One app-server process, serving the threads of one lane identity.
 *
 * @param {{opts: object, log: (line: string) => void, bin?: string,
 *   onEvent?: (event: object) => void, env: object}} input
 */
function createCodexServer(input) {
  const log = input.log;
  const opts = input.opts;
  const sessions = new Set();
  let nextId = 1;
  const pending = new Map();
  let initError = null;

  const child = spawn(input.bin ?? "codex", ["app-server", "--listen", "stdio://"], {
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

  child.on("error", (err) => {
    initError = `spawn error: ${err.message}`;
    log(`codex: ${initError}`, { level: "error", event: "turn_spawn_failed" });
    failAll(initError);
  });
  child.on("exit", (code, signal) => {
    initError = `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
    log(`codex: ${initError}`);
    failAll(initError);
    for (const session of sessions) session.closed = true;
  });
  child.stderr.on("data", lineSplitter((line) => {
    if (/ERROR|WARN/i.test(line)) log(`codex: ${line.slice(0, 300)}`);
  }));

  const write = (value) => {
    try {
      writeJsonLine(child.stdin, value);
    } catch (err) {
      log(`codex: write failed: ${err.message}`);
    }
  };

  const requestRaw = (method, params) => {
    if (initError !== null) return Promise.reject(new Error(initError));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      write({ jsonrpc: "2.0", id, method, params });
    });
  };

  // Every request waits for the handshake: app-server does not accept
  // thread/turn requests before `initialize`.
  const handshake = requestRaw("initialize", {
    clientInfo: CLIENT_INFO,
    capabilities: { experimentalApi: true },
  })
    .then((result) => {
      write({ jsonrpc: "2.0", method: "initialized" });
      return result;
    })
    .catch((err) => {
      initError = `initialize failed: ${err.message}`;
      log(`codex: ${initError}`);
      throw err;
    });
  const request = async (method, params) => {
    await handshake;
    return requestRaw(method, params);
  };

  const server = {
    actorKind: "codex",
    get pid() {
      return child.pid ?? null;
    },
    request,
    log,
    onEvent: input.onEvent ?? null,
    openSession(options) {
      const session = new CodexSession({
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

  child.stdout.on("data", lineSplitter((line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log(`codex: non-JSON output: ${line.slice(0, 200)}`);
      return;
    }
    // A response to one of our requests.
    if (message.id !== undefined && message.method === undefined) {
      const entry = pending.get(message.id);
      if (entry === undefined) return;
      pending.delete(message.id);
      if (message.error !== undefined && message.error !== null) {
        entry.reject(new Error(String(message.error.message ?? "codex error")));
      } else {
        entry.resolve(message.result ?? {});
      }
      return;
    }
    // A request from the server (approval, user input): answer, never hang.
    if (message.id !== undefined && typeof message.method === "string") {
      const reply = serverReply(message.method, message.params);
      write({ jsonrpc: "2.0", id: message.id, result: reply });
      return;
    }
    // A notification.
    if (typeof message.method === "string") {
      const params = message.params ?? {};
      const threadId = params.threadId ?? params.thread?.id;
      for (const session of sessions) {
        if (session.threadId !== null && (threadId === undefined || session.threadId === threadId)) {
          session.handleNotification(message.method, params);
        }
      }
    }
  }));

  return server;
}

/**
 * The codex kind pool: one app-server per distinct lane identity.
 *
 * @param {{opts: object, log: (line: string) => void, bin?: string, onEvent?: (event: object) => void}} input
 */
export function createCodexPool(input) {
  const opts = input.opts ?? {};
  // TP-0567 — `thread/start` carries no per-thread env, so the row's agent can
  // only live in the server process's env: one shared server would write every
  // codex lane as one agent. A server spawns lazily on the first session of its
  // identity and is reused by later ones; `close()` reaps each. The bound is
  // the deployment's distinct codex-lane agents — a handful, not per session.
  const servers = new Map();
  const serverFor = (agentEnv) => {
    const key = String(agentEnv?.[AGENT_ENV] ?? "");
    let server = servers.get(key);
    if (server === undefined) {
      server = createCodexServer({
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
    actorKind: "codex",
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
    },
    get size() {
      let total = 0;
      for (const server of servers.values()) total += server.size;
      return total;
    },
  };
}
