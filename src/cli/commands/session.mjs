/**
 * `session set|close|list` (A1) — the "which conversation was working on this
 * card" trail, and the resume key (§4.1).
 *
 * The session id is deterministic from `(task, owner, seg)`, so when
 * `--session-id` is omitted the CLI derives it: a resumed conversation keeps
 * its id without anybody having to remember it.
 */

import { SESSION_STATUS } from "../../foundation/board-vocabulary.mjs";
import { sessionId as deriveSessionId } from "../../foundation/ids.mjs";
import { usageError } from "../../foundation/transport/errors.mjs";
import { table } from "../output/human.mjs";

/**
 * TP-0416 — the telemetry flag group shared by `session set` and `session close`.
 *
 * One group, one `telemetry` object in the POST body (plan §7.2): the loop
 * observes the snapshot at a turn boundary and writes it with the same command
 * that records the status, so a close carries the final values in the one
 * transaction that closes the row.
 *
 * `--model` repeats: the model is a **set** (a gateway can route one harness to
 * several models), and the board derives the primary from the first entry.
 */
const TELEMETRY_FLAGS = [
  { flag: "model", key: "models", as: "string", value: "<name>", repeat: true, summary: "Telemetry: the model set (repeatable; the first is the primary)." },
  { flag: "role-skill", key: "roleSkill", as: "string", value: "<name>", summary: "Telemetry: the role skill the lane loaded." },
  { flag: "role-skill-source", key: "roleSkillSource", as: "string", value: "<host-inject|opener>", summary: "Telemetry: how the role skill entered the context." },
  { flag: "skills", key: "skills", as: "string", value: "<json>", summary: "Telemetry: the aggregated skill-evidence array (JSON)." },
  { flag: "tokens-input", key: "tokensInput", as: "number", value: "<n>", summary: "Telemetry: cumulative input tokens." },
  { flag: "tokens-output", key: "tokensOutput", as: "number", value: "<n>", summary: "Telemetry: cumulative output tokens." },
  { flag: "tokens-cache-read", key: "tokensCacheRead", as: "number", value: "<n>", summary: "Telemetry: cumulative cache-read tokens." },
  { flag: "tokens-cache-write", key: "tokensCacheWrite", as: "number", value: "<n>", summary: "Telemetry: cumulative cache-write tokens." },
  { flag: "cost-usd", key: "costUsd", as: "number", value: "<n>", summary: "Telemetry: the client-side cost estimate." },
  { flag: "started-at", key: "startedAt", as: "string", value: "<iso>", summary: "Telemetry: the first turn of the usage session." },
  { flag: "active-ms", key: "activeMs", as: "number", value: "<n>", summary: "Telemetry: summed finished-turn wall clock." },
  { flag: "last-turn-ms", key: "lastTurnMs", as: "number", value: "<n>", summary: "Telemetry: the last finished turn's wall clock." },
  { flag: "turns", key: "turns", as: "number", value: "<n>", summary: "Telemetry: finished turns in the usage session." },
  { flag: "usage-session", key: "usageSession", as: "string", value: "<native-id>", summary: "Telemetry: the runtime conversation the values belong to." },
  { flag: "token-source", key: "tokenSource", as: "string", value: "<runtime-report|host-measured|mixed>", summary: "Telemetry: the token provenance." },
  { flag: "runtime-version", key: "runtimeVersion", as: "string", value: "<version>", summary: "Telemetry: the runtime build that reported the numbers." },
];

/** wire key for each telemetry flag (the body is snake_case). */
const TELEMETRY_BODY_KEY = Object.freeze({
  models: "models",
  roleSkill: "role_skill",
  roleSkillSource: "role_skill_source",
  skills: "skills",
  tokensInput: "tokens_input",
  tokensOutput: "tokens_output",
  tokensCacheRead: "tokens_cache_read",
  tokensCacheWrite: "tokens_cache_write",
  costUsd: "cost_usd",
  startedAt: "started_at",
  activeMs: "active_ms",
  lastTurnMs: "last_turn_ms",
  turns: "turns",
  usageSession: "usage_session",
  tokenSource: "token_source",
  runtimeVersion: "runtime_version",
});

/**
 * The `telemetry` body object built from the flags, or `undefined` when none was
 * given (the board then keeps every recorded value — close is a merge).
 *
 * `--skills` is JSON because the evidence array is structured and a flat flag
 * per member would be a second, drifting schema. A parse failure is a usage
 * error (exit 2): it is "you typed it wrong", not "the board said no".
 *
 * @param {object} flags
 * @returns {object|undefined}
 */
function telemetryBody(flags) {
  const telemetry = {};
  for (const [key, wireKey] of Object.entries(TELEMETRY_BODY_KEY)) {
    if (flags[key] !== undefined) telemetry[wireKey] = flags[key];
  }
  if (flags.skills !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(flags.skills);
    } catch {
      throw usageError("session: --skills must be a JSON array", {
        fix: "pass the evidence array as JSON, e.g. --skills '[{\"name\":\"meerkat-cli\",\"sources\":[\"skill-tool\"]}]'",
      });
    }
    if (!Array.isArray(parsed)) {
      throw usageError("session: --skills must be a JSON array", { fix: "the evidence is one array of skill objects" });
    }
    telemetry.skills = parsed;
  }
  return Object.keys(telemetry).length === 0 ? undefined : telemetry;
}

export const COMMANDS = [
  {
    name: "set",
    summary: "Register (or refresh) an agent session for a task.",
    usage: "session set <id|identifier> --seg <seg> --owner-kind <name> [--owner <name>] [--phase <phase>] [--goal <text>] [--meta k=v]… [telemetry flags]",
    positionals: [{ name: "ref", summary: "Task id or identifier." }],
    flags: [
      { flag: "seg", key: "seg", as: "string", value: "<seg>", required: true },
      { flag: "owner-kind", key: "ownerKind", as: "string", value: "<name>", required: true, summary: "The owner's platform kind, e.g. claude, codex." },
      { flag: "owner", key: "owner", as: "string", value: "<name>" },
      { flag: "phase", key: "phase", as: "string", value: "<phase>" },
      { flag: "pid", key: "pid", as: "number", value: "<pid>" },
      { flag: "goal", key: "goal", as: "string", value: "<text>", summary: "One sentence: what this session is for." },
      { flag: "requested-model", key: "requestedModel", as: "string", value: "<id>", summary: "Routing provenance: target model requested at dispatch." },
      { flag: "routing-rule-id", key: "routingRuleId", as: "string", value: "<id>", summary: "Routing provenance: id of the matched routing rule." },
      { flag: "routing-reason", key: "routingReason", as: "string", value: "<text>", summary: "Routing provenance: short explanation of the routing decision." },
      {
        flag: "meta",
        key: "meta",
        as: "kv",
        summary: "Repeatable opaque metadata (harness, thread_id, log, …); a re-registration merges.",
      },
      { flag: "session", key: "sessionRef", as: "string", value: "<task-id>", summary: "Task id used to derive the session id (defaults to the resolved one)." },
      ...TELEMETRY_FLAGS,
    ],
    async run(ctx) {
      // The deterministic id needs the *resolved* task id, so the task is read
      // first — `PROJ-0001` and its uuid must produce the same session.
      const task = (await ctx.client.get(`/api/v1/tasks/${encodeURIComponent(ctx.args.ref)}`)).task;
      const owner = ctx.flags.owner ?? ctx.actor.id;
      const sessionId = ctx.flags.sessionId ?? deriveSessionId(ctx.flags.sessionRef ?? task.id, owner, ctx.flags.seg);
      const { session } = await ctx.client.post(`/api/v1/tasks/${task.identifier}/sessions`, {
        seg: ctx.flags.seg,
        owner,
        owner_kind: ctx.flags.ownerKind,
        session_id: sessionId,
        phase: ctx.flags.phase,
        pid: ctx.flags.pid,
        goal: ctx.flags.goal,
        requested_model: ctx.flags.requestedModel,
        routing_rule_id: ctx.flags.routingRuleId,
        routing_reason: ctx.flags.routingReason,
        meta: ctx.flags.meta,
        telemetry: telemetryBody(ctx.flags),
      });
      return { data: { session }, human: `session ${session.id} ${session.status} (seg ${session.seg}, owner ${session.owner})` };
    },
  },

  {
    name: "id",
    summary: "Derive the deterministic session id without registering a session.",
    usage: "session id <id|identifier> --seg <seg> [--owner <name>] [--session <task-id>]",
    positionals: [{ name: "ref", summary: "Task id or identifier." }],
    flags: [
      { flag: "seg", key: "seg", as: "string", value: "<seg>", required: true },
      { flag: "owner", key: "owner", as: "string", value: "<name>" },
      { flag: "session", key: "sessionRef", as: "string", value: "<task-id>", summary: "Task id used to derive the session id (defaults to the resolved one)." },
    ],
    async run(ctx) {
      // Read-only: the task is resolved, the id is derived, and nothing is
      // registered. The derivation itself is `session set`'s, so a caller can
      // pass this value to an agent and still land on the same row.
      if (typeof ctx.flags.seg !== "string" || ctx.flags.seg.trim() === "") {
        throw usageError("session id: --seg is required and must not be empty", {
          fix: "pass the segment name, e.g. --seg s1",
        });
      }
      const owner = ctx.flags.owner ?? ctx.actor.id;
      if (typeof owner !== "string" || owner.trim() === "") {
        throw usageError("session id: --owner must not be empty", { fix: "pass --owner <name>" });
      }
      const task = (await ctx.client.get(`/api/v1/tasks/${encodeURIComponent(ctx.args.ref)}`)).task;
      // `--session` replaces the task fed to the derivation, exactly as it does
      // for `session set`; `--session-id` is deliberately ignored — this command
      // answers "what does the board derive", not "what did you configure".
      const derivedFrom = ctx.flags.sessionRef ?? task.id;
      const sessionId = deriveSessionId(derivedFrom, owner, ctx.flags.seg);
      return {
        data: {
          session_id: sessionId,
          task_id: task.id,
          task_identifier: task.identifier,
          derived_from: derivedFrom,
          owner,
          seg: ctx.flags.seg,
        },
        // Bare on stdout so `SID=$(taskctl session id …)` works without jq.
        human: sessionId,
      };
    },
  },

  {
    name: "close",
    summary: "Close an agent session, by row id or by its (task, seg, owner_kind, owner) key.",
    usage: "session close <id|identifier> [<session-id>] [--seg <seg>] [--owner <name>] [--owner-kind <kind>] [--failed] [--meta k=v]… [telemetry flags]",
    positionals: [
      { name: "ref", summary: "Task id or identifier." },
      { name: "sessionId", summary: "Session row id; omit when using --seg.", required: false },
    ],
    flags: [
      { flag: "seg", key: "seg", as: "string", value: "<seg>", summary: "Close the session named by this segment instead of a row id." },
      { flag: "owner", key: "owner", as: "string", value: "<name>", summary: "Owner for --seg (default: the acting actor)." },
      { flag: "owner-kind", key: "ownerKind", as: "string", value: "<kind>", summary: "Owner platform kind for --seg (disambiguates cross-platform sessions)." },
      { flag: "failed", key: "failed", as: "boolean", summary: "Close as failed rather than closed." },
      {
        flag: "meta",
        key: "meta",
        as: "kv",
        summary: "Repeatable opaque metadata merged in at close (the settle analytics ride here); an omitted key keeps its recorded value.",
      },
      ...TELEMETRY_FLAGS,
    ],
    async run(ctx) {
      const hasId = ctx.args.sessionId !== undefined;
      const hasSeg = ctx.flags.seg !== undefined;
      if (hasId === hasSeg) {
        throw usageError("session close: pass exactly one of <session-id> or --seg", {
          fix: "use `session close <ref> <session-id>` or `session close <ref> --seg <seg>`",
        });
      }
      if (ctx.flags.owner !== undefined && !hasSeg) {
        throw usageError("session close: --owner is only meaningful with --seg", {
          fix: "the row id already names one session",
        });
      }
      if (ctx.flags.ownerKind !== undefined && !hasSeg) {
        throw usageError("session close: --owner-kind is only meaningful with --seg", {
          fix: "the row id already names one session",
        });
      }
      const status = ctx.flags.failed === true ? SESSION_STATUS.FAILED : SESSION_STATUS.CLOSED;
      const telemetry = telemetryBody(ctx.flags);
      const base = `/api/v1/tasks/${encodeURIComponent(ctx.args.ref)}/sessions`;
      const { session } = hasId
        ? await ctx.client.post(`${base}/${encodeURIComponent(ctx.args.sessionId)}/close`, {
            status,
            meta: ctx.flags.meta,
            telemetry,
          })
        : await ctx.client.post(`${base}/close`, {
            seg: ctx.flags.seg,
            owner: ctx.flags.owner,
            owner_kind: ctx.flags.ownerKind,
            status,
            meta: ctx.flags.meta,
            telemetry,
          });
      return { data: { session }, human: `session ${session.id} → ${session.status}` };
    },
  },

  {
    name: "list",
    summary: "List a task's agent sessions, or the board's sessions by owner/kind/status.",
    usage:
      "session list [<id|identifier>] [--owner <name>] [--owner-kind <kind>] " +
      "[--status running|closed|failed] [--limit <n>]",
    positionals: [{ name: "ref", summary: "Task id or identifier; omit for the board-wide read.", required: false }],
    flags: [
      { flag: "owner", key: "owner", as: "string", value: "<name>", summary: "Board-wide: exact owner." },
      { flag: "owner-kind", key: "ownerKind", as: "string", value: "<kind>", summary: "Board-wide: exact owner kind." },
      { flag: "status", key: "status", as: "string", value: "<status>", summary: "Board-wide: running|closed|failed." },
      { flag: "limit", key: "limit", as: "number", value: "<n>", summary: "Board-wide: newest first (default 200)." },
    ],
    async run(ctx) {
      const ref = ctx.args.ref;
      if (ref !== undefined) {
        const { sessions } = await ctx.client.get(`/api/v1/tasks/${encodeURIComponent(ref)}/sessions`);
        const human = sessions.length === 0
          ? "no sessions"
          : table(["id", "seg", "owner", "owner_kind", "status", "phase", "goal"], sessions.map((s) => [
              s.id,
              s.seg,
              s.owner,
              s.owner_kind,
              s.status,
              s.phase ?? "-",
              s.goal || "-",
            ]));
        return { data: { sessions }, human };
      }

      const filtered = ctx.flags.owner !== undefined
        || ctx.flags.ownerKind !== undefined
        || ctx.flags.status !== undefined;
      if (!filtered) {
        throw usageError("session list: pass a card ref, or --owner/--owner-kind/--status", {
          fix: "a board-wide read needs one filter; the per-card read is `session list <ref>`",
        });
      }
      const { sessions } = await ctx.client.get("/api/v1/sessions", {
        query: {
          owner: ctx.flags.owner,
          owner_kind: ctx.flags.ownerKind,
          status: ctx.flags.status,
          limit: ctx.flags.limit,
        },
      });
      const human = sessions.length === 0
        ? "no sessions"
        : table(["task", "id", "seg", "owner", "owner_kind", "status", "phase", "goal"], sessions.map((s) => [
            s.task_id,
            s.id,
            s.seg,
            s.owner,
            s.owner_kind,
            s.status,
            s.phase ?? "-",
            s.goal || "-",
          ]));
      return { data: { sessions }, human };
    },
  },
];
