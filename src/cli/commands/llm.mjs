/**
 * `llm models|rules` — manage per-platform model catalogs and ordered LLM
 * routing rules over the board's HTTP API (0017 / ADR 0055).
 *
 *   * `taskctl llm models list [--kind <claude|codex|pi|antigravity>] [--json]`
 *   * `taskctl llm models sync --file <path|-> [--kind <claude|codex|pi|antigravity>] [--json]`
 *   * `taskctl llm rules list [--json]`
 *   * `taskctl llm rules set --file <path|-> [--json]`
 *
 * Uses `--kind` (never redeclaring global `--actor-kind`) to filter or scope
 * the target platform independently of the calling actor's identity.
 */

import { homedir } from "node:os";

import { LLM_MODEL_ACTOR_KINDS, ROLE_LANE, TASK_KIND } from "../../foundation/board-vocabulary.mjs";
import { reviewIdentityOf } from "../../foundation/review-identity.mjs";
import { effectiveKindOrder, loadRoles, selectRole, selectWorkerRole } from "../../foundation/roles.mjs";
import { resolveLoopState } from "../../foundation/state-dir.mjs";
import { usageError } from "../../foundation/transport/errors.mjs";
import { table } from "../output/human.mjs";
import { readTextSourceNamed } from "./text-source.mjs";

const KIND_LIST = LLM_MODEL_ACTOR_KINDS.join("|");

/** Parse a JSON payload read from `--file <path|->`, surfacing syntax errors as `CLI_USAGE`. */
function parseJsonPayload(text, what) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw usageError(`${what} is not valid JSON: ${err.message}`, {
      fix: "pass a valid JSON file or pipe JSON on stdin with --file -",
    });
  }
}

/** Flatten `models_by_kind` in canonical platform order for human rendering. */
function flattenModels(modelsByKind) {
  const rows = [];
  for (const kind of LLM_MODEL_ACTOR_KINDS) {
    for (const model of modelsByKind?.[kind] ?? []) rows.push(model);
  }
  return rows;
}

export const COMMANDS = [
  {
    name: "models",
    summary: "List or idempotently sync per-platform available model catalogs.",
    usage: `llm models list [--kind <${KIND_LIST}>] | sync --file <path|-> [--kind <${KIND_LIST}>]`,
    positionals: [{ name: "action", summary: "list | sync." }],
    flags: [
      {
        flag: "kind",
        key: "kind",
        as: "string",
        value: `<${KIND_LIST}>`,
        summary: "Filter `list` or scope `sync` to one loop platform kind.",
      },
      {
        flag: "file",
        key: "file",
        as: "string",
        value: "<path|->",
        summary: "JSON models payload for `sync` (`-` reads stdin).",
      },
    ],
    async run(ctx) {
      const action = ctx.args.action;
      if (!["list", "sync"].includes(action)) {
        throw usageError(`llm models: unknown action '${action}' — expected list or sync`, {
          fix: "run `taskctl llm models --help`",
        });
      }

      if (action === "list") {
        if (ctx.flags.file !== undefined) {
          throw usageError("llm models list: --file is only valid for `llm models sync`", {
            fix: "use `taskctl llm models sync --file <path|->` to upload a catalog",
          });
        }
        const data = await ctx.client.get("/api/v1/llm-routing", {
          query: { actor_kind: ctx.flags.kind },
        });
        const models = flattenModels(data.models_by_kind);
        const human =
          models.length === 0
            ? "no models"
            : table(
                ["actor_kind", "model_id", "display_name", "default", "source", "available"],
                models.map((m) => [
                  m.actor_kind,
                  m.model_id,
                  m.display_name,
                  m.is_default ? "yes" : "-",
                  m.source,
                  m.available ? "yes" : "no",
                ]),
              );
        return {
          data: {
            models,
            models_by_kind: data.models_by_kind,
            limits: data.limits,
          },
          human,
        };
      }

      // sync
      if (ctx.flags.file === undefined) {
        throw usageError("llm models sync: --file <path|-> is required", {
          fix: "pass --file <path> or --file - to read the JSON payload from stdin",
        });
      }
      const raw = await readTextSourceNamed(ctx, ctx.flags.file, "models payload");
      const parsed = parseJsonPayload(raw, "llm models sync: --file");
      let body;
      if (Array.isArray(parsed)) {
        body = {
          ...(ctx.flags.kind === undefined ? {} : { actor_kind: ctx.flags.kind }),
          models: parsed,
        };
      } else if (parsed !== null && typeof parsed === "object") {
        const actorKind = ctx.flags.kind ?? parsed.actor_kind;
        body = {
          ...(actorKind === undefined ? {} : { actor_kind: actorKind }),
          models: parsed.models,
        };
      } else {
        throw usageError("llm models sync: payload must be a JSON object ({actor_kind?, models}) or array", {
          fix: 'example: {"actor_kind":"codex","models":[{"model_id":"o3","source":"cli_probe"}]}',
        });
      }

      const data = await ctx.client.post("/api/v1/llm-routing/models", body);
      const models = flattenModels(data.models_by_kind);
      const status = data.changed ? `synced ${models.length} model(s)` : "no changes (already in sync)";
      return {
        data: {
          changed: data.changed,
          models,
          models_by_kind: data.models_by_kind,
          limits: data.limits,
        },
        human: status,
      };
    },
  },

  {
    name: "rules",
    summary: "List or atomically replace ordered LLM routing rules.",
    usage: "llm rules list | set --file <path|->",
    positionals: [{ name: "action", summary: "list | set." }],
    flags: [
      {
        flag: "file",
        key: "file",
        as: "string",
        value: "<path|->",
        summary: "JSON rules payload for `set` (`-` reads stdin).",
      },
    ],
    async run(ctx) {
      const action = ctx.args.action;
      if (!["list", "set"].includes(action)) {
        throw usageError(`llm rules: unknown action '${action}' — expected list or set`, {
          fix: "run `taskctl llm rules --help`",
        });
      }

      if (action === "list") {
        if (ctx.flags.file !== undefined) {
          throw usageError("llm rules list: --file is only valid for `llm rules set`", {
            fix: "use `taskctl llm rules set --file <path|->` to replace rules",
          });
        }
        const data = await ctx.client.get("/api/v1/llm-routing");
        const rules = data.rules ?? [];
        const human =
          rules.length === 0
            ? "no routing rules"
            : table(
                ["rank", "id", "enabled", "roles", "kinds", "target", "condition"],
                rules.map((r) => [
                  `#${r.rank + 1}`,
                  r.id,
                  r.enabled ? "yes" : "no",
                  r.match_roles.length === 0 ? "*" : r.match_roles.join(","),
                  r.match_kinds.length === 0 ? "*" : r.match_kinds.join(","),
                  `${r.target_actor_kind}:${r.target_model}`,
                  r.condition_prompt || "-",
                ]),
              );
        return { data: { rules, limits: data.limits }, human };
      }

      // set
      if (ctx.flags.file === undefined) {
        throw usageError("llm rules set: --file <path|-> is required", {
          fix: "pass --file <path> or --file - to read the JSON rules from stdin",
        });
      }
      const raw = await readTextSourceNamed(ctx, ctx.flags.file, "routing rules");
      const parsed = parseJsonPayload(raw, "llm rules set: --file");
      let rules;
      if (Array.isArray(parsed)) {
        rules = parsed;
      } else if (parsed !== null && typeof parsed === "object" && Array.isArray(parsed.rules)) {
        rules = parsed.rules;
      } else {
        throw usageError("llm rules set: payload must be a JSON array or {\"rules\": [...]}", {
          fix: 'example: {"rules":[{"match_kinds":["review"],"target_actor_kind":"codex","target_model":"o3"}]}',
        });
      }

      const data = await ctx.client.put("/api/v1/llm-routing", { rules });
      return {
        data: { rules: data.rules, limits: data.limits },
        human: `saved ${data.rules.length} routing rule(s)`,
      };
    },
  },

  {
    name: "match",
    summary: "Diagnose which routing rule and (actor_kind, model) a card resolves to.",
    usage: `llm match <id|identifier> [--kind <${KIND_LIST}>] [--home <dir>] [--roles-dir <dir>] [--state-dir <dir>] [--no-cache]`,
    positionals: [{ name: "ref", summary: "Task id or identifier." }],
    flags: [
      {
        flag: "kind",
        key: "kind",
        as: "string",
        value: `<${KIND_LIST}>`,
        summary: "Override the primary platform kind used for semantic routing.",
      },
      {
        flag: "home",
        key: "home",
        as: "string",
        value: "<dir>",
        summary: "Home directory for local role discovery.",
      },
      {
        flag: "roles-dir",
        key: "rolesDir",
        as: "string",
        value: "<dir>",
        summary: "Explicit team-roles directory for local role discovery.",
      },
      {
        flag: "state-dir",
        key: "stateDir",
        as: "string",
        value: "<dir>",
        summary: "Loop state directory (for reading llm-routes.cache.json).",
      },
      {
        flag: "no-cache",
        key: "noCache",
        as: "boolean",
        summary: "Bypass llm-routes.cache.json and evaluate fresh.",
      },
    ],
    async run(ctx) {
      if (ctx.flags.kind !== undefined && !LLM_MODEL_ACTOR_KINDS.includes(ctx.flags.kind)) {
        throw usageError(`llm match: --kind must be one of ${LLM_MODEL_ACTOR_KINDS.join(", ")}`, {
          fix: `pass --kind <${KIND_LIST}>`,
        });
      }
      const env = ctx.env ?? process.env;
      const primaryKind =
        ctx.flags.kind ??
        (LLM_MODEL_ACTOR_KINDS.includes(ctx.actor?.kind) ? ctx.actor.kind : "claude");
      const home = ctx.flags.home ?? env.HOME ?? homedir();
      const stateDir =
        ctx.flags.stateDir ??
        resolveLoopState({ home, actorKind: primaryKind, env }).dir;

      const [{ task }, routing] = await Promise.all([
        ctx.client.get(`/api/v1/tasks/${encodeURIComponent(ctx.args.ref)}`),
        ctx.client.get("/api/v1/llm-routing"),
      ]);

      const [{ availableKinds }, { routeCardsBatch }] = await Promise.all([
        import("../../orchestrator/platforms.mjs"),
        import("../../orchestrator/semantic-router.mjs"),
      ]);

      const roleSet = loadRoles({
        home,
        primaryKind,
        explicitDir: ctx.flags.rolesDir ?? null,
      });
      const availSet = availableKinds({ env });
      const orderedAvailable = effectiveKindOrder(primaryKind).filter((kind) => availSet.has(kind));
      const effectiveAvailable = orderedAvailable.length > 0 ? orderedAvailable : [primaryKind];

      const isReview = reviewIdentityOf(task).isReview || task.kind === TASK_KIND.REVIEW;
      const assigneeName = task.assignee?.display_name ?? task.assignee_id ?? "";
      const assigneeKind = task.assignee?.kind ?? task.assignee_kind ?? null;
      const roleObj = isReview
        ? selectRole(roleSet, assigneeName, "reviewer")
        : (selectRole(roleSet, assigneeName, ROLE_LANE.WORKER) ?? selectWorkerRole(roleSet));
      const roleName = roleObj ? roleObj.agent : (assigneeName || null);
      const installedOn = roleObj
        ? roleObj.installedOn
        : roleSet.roles.length === 0
          ? effectiveAvailable
          : [];

      const decisions = await routeCardsBatch({
        items: [
          {
            card: task,
            role: roleName,
            installedOn,
            availableKinds: effectiveAvailable,
            assigneeKind,
          },
        ],
        rules: routing.rules,
        modelsByKind: routing.models_by_kind,
        primaryKind,
        stateDir,
        useCache: ctx.flags.noCache !== true,
        writeCache: false,
        env,
      });
      const decision = decisions.get(String(task.identifier));
      const pf = decision.prefilter;
      const data = {
        card: {
          id: task.id,
          identifier: task.identifier,
          title: task.title,
          kind: task.kind,
          project: task.project_id,
          version: task.version,
          role: roleName,
          assignee_kind: assigneeKind,
        },
        primary_kind: primaryKind,
        carriers: pf.carriers,
        prefilter: {
          outcome: pf.outcome,
          reason: pf.reason,
          candidates: pf.candidates.map((r) => ({
            id: r.id,
            rank: r.rank,
            name: r.name,
            condition_prompt: r.condition_prompt,
            target_actor_kind: r.target_actor_kind,
            target_model: r.target_model,
          })),
          matched_rule: pf.matchedRule ? pf.matchedRule.id : null,
          fallback_rule: pf.fallbackRule ? pf.fallbackRule.id : null,
          truncated_count: pf.truncatedCount,
        },
        decision: {
          gate: decision.gate,
          cache_hit: decision.cacheHit === true,
          fallback: decision.fallback === true,
          actor_kind: decision.actorKind,
          requested_model: decision.requestedModel,
          routing_rule_id: decision.routingRuleId,
          routing_reason: decision.routingReason,
        },
      };

      const lines = [
        `card: ${task.identifier} (${task.kind}, role=${roleName ?? "-"})`,
        `carriers: ${data.carriers.length > 0 ? data.carriers.join(", ") : "none"} (primary=${primaryKind})`,
        `prefilter: ${data.prefilter.outcome} (${data.prefilter.reason}, candidates=${data.prefilter.candidates.length}, truncated=${data.prefilter.truncated_count})`,
        `decision: gate=${data.decision.gate} target=${data.decision.actor_kind ?? "-"}:${data.decision.requested_model ?? "<cli-default>"} rule=${data.decision.routing_rule_id ?? "-"}`,
        ...(data.decision.routing_reason ? [`reason: ${data.decision.routing_reason}`] : []),
      ];
      return { data, human: lines.join("\n") };
    },
  },
];
