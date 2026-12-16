/**
 * Run steering CLI surface (BM-12 / ADR 0056):
 *   - `taskctl steer <ref> <message> (--as-human | --as-director) [--idem <key>] [--json]`
 *   - `taskctl supplement list <ref> [--session <id>] [--dispatch-gen <n>] [--status <status>] [--limit <n>] [--json]`
 *   - `taskctl supplement get <supplement-id> [--json]`
 *   - `taskctl supplement receipt <supplement-id> --status <delivered|retryable|failed> --dispatch-gen <n> [--reason <code>] [--error <text>] [--no-attempt] [--json]`
 */

import {
  SUPPLEMENT_FAILURE_REASONS,
  SUPPLEMENT_STATUS,
  SUPPLEMENT_STATUSES,
} from "../../foundation/board-vocabulary.mjs";
import { AGENT_TURN_ENV, HUMAN_KIND } from "../../foundation/constants.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { table } from "../output/human.mjs";

const RECEIPT_STATUS_CHOICES = [
  SUPPLEMENT_STATUS.DELIVERED,
  SUPPLEMENT_STATUS.RETRYABLE,
  SUPPLEMENT_STATUS.FAILED,
];

/** Top-level `taskctl steer` command. */
export const TOP_LEVEL_COMMANDS = [
  {
    name: "steer",
    summary: "Send mid-run guidance to a card's active running session (human or Director only; agents refused).",
    usage: "steer <ref> <message> (--as-human | --as-director) [--idem <key>]",
    positionals: [
      { name: "ref", summary: "Task id or identifier." },
      { name: "message", summary: "Mid-run guidance text (1..4000 chars)." },
    ],
    flags: [
      {
        flag: "as-director",
        key: "asDirector",
        as: "boolean",
        summary: "Write as the cross-role Director supervisor (system:Director).",
      },
      {
        flag: "idem",
        key: "idem",
        as: "string",
        value: "<key>",
        summary: "Optional idempotency key scoped to the active run.",
      },
    ],
    async run(ctx) {
      // Layer 1 (defense-in-depth): never allow steer inside an agent turn env.
      if (String(ctx.env?.[AGENT_TURN_ENV] ?? "").trim() === "1") {
        throw new DomainError(ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN, {
          message: "agents running inside an active turn may never invoke `taskctl steer`",
          details: { env: AGENT_TURN_ENV },
        });
      }
      // Layer 2 (CLI contract guard): reject `--agent`, require `--as-human` or `--as-director`.
      if (ctx.flags.asHuman === true && ctx.flags.asDirector === true) {
        throw new DomainError(ERROR_CODE.CLI_USAGE, {
          message: "pass either --as-human or --as-director, not both",
          details: { fields: ["asHuman", "asDirector"] },
        });
      }
      if (ctx.flags.agent !== undefined) {
        throw new DomainError(ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN, {
          message: "`taskctl steer` refuses `--agent`; agents may never steer",
          details: { field: "agent", received: ctx.flags.agent },
          hint: { fix: "use --as-human or --as-director" },
        });
      }
      if (ctx.flags.asHuman !== true && ctx.flags.asDirector !== true) {
        if (ctx.actor?.kind !== HUMAN_KIND) {
          throw new DomainError(ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN, {
            message: "agents may never invoke `taskctl steer`; use --as-human or --as-director",
            details: { actorKind: ctx.actor?.kind ?? null },
            hint: { fix: "pass --as-human (human) or --as-director (Director lane)" },
          });
        }
        throw new DomainError(ERROR_CODE.CLI_USAGE, {
          message: "`taskctl steer` requires --as-human or --as-director",
          hint: { fix: "pass --as-human or --as-director" },
        });
      }

      const payload = {
        body: ctx.args.message,
        ...(ctx.flags.idem === undefined ? {} : { idem: ctx.flags.idem }),
      };
      const { supplement, run_cap } = await ctx.client.post(
        `/api/v1/tasks/${encodeURIComponent(ctx.args.ref)}/supplements`,
        payload,
      );
      return {
        data: { supplement, run_cap },
        human: `steered ${ctx.args.ref} (#${supplement.seq}, ${run_cap.used}/${run_cap.limit}, status=${supplement.status}, id=${supplement.id})`,
      };
    },
  },
];

/** `taskctl supplement list|get|receipt`. */
export const COMMANDS = [
  {
    name: "list",
    summary: "List mid-run supplements and active-run steering state for a card.",
    usage: "supplement list <ref> [--session <id>] [--dispatch-gen <n>] [--status <status>] [--limit <n>]",
    positionals: [{ name: "ref", summary: "Task id or identifier." }],
    flags: [
      { flag: "session", key: "session", as: "string", value: "<id>", summary: "Filter by board session id." },
      { flag: "dispatch-gen", key: "dispatchGen", as: "number", value: "<n>", summary: "Filter by dispatch generation." },
      {
        flag: "status",
        key: "status",
        as: "string",
        value: "<status>",
        summary: SUPPLEMENT_STATUSES.join("|"),
      },
      { flag: "limit", key: "limit", as: "number", value: "<n>", summary: "Maximum rows to return." },
    ],
    async run(ctx) {
      const { supplements, active_run } = await ctx.client.get(
        `/api/v1/tasks/${encodeURIComponent(ctx.args.ref)}/supplements`,
        {
          query: {
            session_id: ctx.flags.session,
            dispatch_gen: ctx.flags.dispatchGen,
            status: ctx.flags.status,
            limit: ctx.flags.limit,
          },
        },
      );
      const human =
        supplements.length === 0
          ? "no supplements"
          : table(
              ["seq", "status", "attempts", "reason", "author", "body"],
              supplements.map((s) => [
                `#${s.seq}`,
                s.status,
                String(s.attempts ?? 0),
                s.failure_reason ?? "-",
                `${s.author?.display_name ?? s.author_id} (${s.author_kind})`,
                s.body.length > 60 ? `${s.body.slice(0, 57)}...` : s.body,
              ]),
            );
      return { data: { supplements, active_run }, human };
    },
  },

  {
    name: "get",
    summary: "Fetch one mid-run supplement by id.",
    usage: "supplement get <supplement-id>",
    positionals: [{ name: "id", summary: "Supplement id." }],
    flags: [],
    async run(ctx) {
      const { supplement } = await ctx.client.get(
        `/api/v1/supplements/${encodeURIComponent(ctx.args.id)}`,
      );
      return {
        data: { supplement },
        human: `${supplement.id}  #${supplement.seq}  ${supplement.status}  ${supplement.body}`,
      };
    },
  },

  {
    name: "receipt",
    summary: "Record a delivery receipt for a supplement (Board system identity only).",
    usage:
      "supplement receipt <supplement-id> --status <delivered|retryable|failed> --dispatch-gen <n> [--reason <code>] [--error <text>] [--no-attempt]",
    positionals: [{ name: "id", summary: "Supplement id." }],
    flags: [
      {
        flag: "status",
        key: "status",
        as: "string",
        value: "<status>",
        required: true,
        summary: RECEIPT_STATUS_CHOICES.join("|"),
      },
      {
        flag: "dispatch-gen",
        key: "dispatchGen",
        as: "number",
        value: "<n>",
        required: true,
        summary: "Target session dispatch generation (CAS fence).",
      },
      {
        flag: "reason",
        key: "reason",
        as: "string",
        value: "<code>",
        summary: SUPPLEMENT_FAILURE_REASONS.join("|"),
      },
      {
        flag: "error",
        key: "error",
        as: "string",
        value: "<text>",
        summary: "Optional diagnostic error detail.",
      },
      {
        flag: "no-attempt",
        key: "noAttempt",
        as: "boolean",
        summary: "Do not increment delivery attempts (used for run_ended / stale_dispatch).",
      },
    ],
    async run(ctx) {
      const payload = {
        status: ctx.flags.status,
        dispatch_gen: ctx.flags.dispatchGen,
        ...(ctx.flags.reason === undefined ? {} : { reason: ctx.flags.reason }),
        ...(ctx.flags.error === undefined ? {} : { error: ctx.flags.error }),
        ...(ctx.flags.noAttempt === true ? { attempted: false } : {}),
      };
      const { supplement } = await ctx.client.post(
        `/api/v1/supplements/${encodeURIComponent(ctx.args.id)}/receipt`,
        payload,
      );
      return {
        data: { supplement },
        human: `receipt ${supplement.id}  status=${supplement.status}  attempts=${supplement.attempts}`,
      };
    },
  },
];
