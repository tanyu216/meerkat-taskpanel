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

import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_ROUTING_BOOTSTRAP_LANG,
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_STATUSES,
  ROLE_LANE,
  TASK_KIND,
} from "../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { reviewIdentityOf } from "../../foundation/review-identity.mjs";
import { effectiveKindOrder, loadRoles, selectRole, selectWorkerRole } from "../../foundation/roles.mjs";
import { resolveLoopState } from "../../foundation/state-dir.mjs";
import { usageError } from "../../foundation/transport/errors.mjs";
import { table } from "../output/human.mjs";
import { loadLlmBootstrap, loadLlmRouter } from "./loop.mjs";
import { readTextSourceNamed } from "./text-source.mjs";

const KIND_LIST = LLM_MODEL_ACTOR_KINDS.join("|");
const BOOTSTRAP_LANG_LIST = LLM_ROUTING_BOOTSTRAP_LANGS.join("|");
const BOOTSTRAP_STATUS_LIST = LLM_ROUTING_BOOTSTRAP_STATUSES.join("|");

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
                ["rank", "id", "enabled", "roles", "kinds", "labels", "target", "condition"],
                rules.map((r) => [
                  `#${r.rank + 1}`,
                  r.id,
                  r.enabled ? "yes" : "no",
                  r.match_roles.length === 0 ? "*" : r.match_roles.join(","),
                  r.match_kinds.length === 0 ? "*" : r.match_kinds.join(","),
                  (r.match_labels ?? []).length === 0 ? "*" : r.match_labels.join(","),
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
          fix: 'example: {"rules":[{"match_kinds":["review"],"match_labels":["security"],"target_actor_kind":"codex","target_model":"o3"}]}',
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

      const { availableKinds, routeCardsBatch } = await loadLlmRouter();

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
          labels: Array.isArray(task.labels) ? task.labels : [],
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

  {
    name: "bootstrap",
    summary: "List, settle, cancel, or locally run one-click LLM routing bootstrap.",
    usage: `llm bootstrap list [--status <${BOOTSTRAP_STATUS_LIST}>] [--limit <n>] | complete <id> --file <path|-> | fail <id> --reason <text> | cancel <id> | run [--lang <${BOOTSTRAP_LANG_LIST}>] [--dry-run] [--kind <${KIND_LIST}>] [--home <dir>] [--roles-dir <dir>] [--state-dir <dir>]`,
    positionals: [
      { name: "action", summary: "list | complete | fail | cancel | run." },
      { name: "id", required: false, summary: "Bootstrap request id (required for complete, fail, cancel)." },
    ],
    flags: [
      {
        flag: "status",
        key: "status",
        as: "string",
        value: `<${BOOTSTRAP_STATUS_LIST}>`,
        summary: "Filter `list` by bootstrap status.",
      },
      {
        flag: "limit",
        key: "limit",
        as: "number",
        value: "<n>",
        summary: "Maximum rows returned by `list`.",
      },
      {
        flag: "file",
        key: "file",
        as: "string",
        value: "<path|->",
        summary: "JSON rules payload for `complete` (`-` reads stdin).",
      },
      {
        flag: "reason",
        key: "reason",
        as: "string",
        value: "<text>",
        summary: "Failure reason recorded by `fail`.",
      },
      {
        flag: "lang",
        key: "lang",
        as: "string",
        value: `<${BOOTSTRAP_LANG_LIST}>`,
        summary: "Output language for generated rule descriptions (`run`, default `en`).",
      },
      {
        flag: "dry-run",
        key: "dryRun",
        as: "boolean",
        summary: "Preview generated rules without writing to the board (`run`).",
      },
      {
        flag: "kind",
        key: "kind",
        as: "string",
        value: `<${KIND_LIST}>`,
        summary: "Override the primary platform kind for `run`.",
      },
      {
        flag: "home",
        key: "home",
        as: "string",
        value: "<dir>",
        summary: "Home directory for local role and model discovery (`run`).",
      },
      {
        flag: "roles-dir",
        key: "rolesDir",
        as: "string",
        value: "<dir>",
        summary: "Explicit team-roles directory (`run`).",
      },
      {
        flag: "state-dir",
        key: "stateDir",
        as: "string",
        value: "<dir>",
        summary: "Loop state directory for model catalog cache (`run`).",
      },
    ],
    async run(ctx) {
      const action = ctx.args.action;
      if (!["list", "complete", "fail", "cancel", "run"].includes(action)) {
        throw usageError(
          `llm bootstrap: unknown action '${action}' — expected list, complete, fail, cancel, or run`,
          { fix: "run `taskctl llm bootstrap --help`" },
        );
      }

      if (action === "list") {
        if (ctx.args.id !== undefined) {
          throw usageError("llm bootstrap list: unexpected positional argument", {
            fix: "usage: taskctl llm bootstrap list [--status <status>] [--limit <n>]",
          });
        }
        const data = await ctx.client.get("/api/v1/llm-routing/bootstraps", {
          query: {
            status: ctx.flags.status,
            limit: ctx.flags.limit,
          },
        });
        const bootstraps = data.bootstraps ?? [];
        const human =
          bootstraps.length === 0
            ? "no routing bootstrap requests"
            : table(
                ["id", "status", "lang", "created_at", "rules", "error"],
                bootstraps.map((row) => [
                  row.id,
                  row.status,
                  row.lang,
                  row.created_at,
                  String(row.generated_rules?.length ?? 0),
                  row.last_error ?? "-",
                ]),
              );
        return { data: { bootstraps }, human };
      }

      if (action === "complete") {
        const id = ctx.args.id;
        if (!id) {
          throw usageError("llm bootstrap complete: missing argument <id>", {
            fix: "usage: taskctl llm bootstrap complete <id> --file <path|->",
          });
        }
        if (ctx.flags.file === undefined) {
          throw usageError("llm bootstrap complete: --file <path|-> is required", {
            fix: "pass --file <path> or --file - to read the JSON rules from stdin",
          });
        }
        const raw = await readTextSourceNamed(ctx, ctx.flags.file, "bootstrap rules");
        const parsed = parseJsonPayload(raw, "llm bootstrap complete: --file");
        let rules;
        if (Array.isArray(parsed)) {
          rules = parsed;
        } else if (parsed !== null && typeof parsed === "object" && Array.isArray(parsed.rules)) {
          rules = parsed.rules;
        } else {
          throw usageError("llm bootstrap complete: payload must be a JSON array or {\"rules\": [...]}", {
            fix: 'example: {"rules":[{"match_kinds":["review"],"target_actor_kind":"codex","target_model":"gpt-5.3-codex"}]}',
          });
        }
        const data = await ctx.client.post(
          `/api/v1/llm-routing/bootstrap/${encodeURIComponent(id)}/complete`,
          { rules },
        );
        return {
          data,
          human: `completed bootstrap ${id} with ${data.rules?.length ?? 0} routing rule(s)`,
        };
      }

      if (action === "fail") {
        const id = ctx.args.id;
        if (!id) {
          throw usageError("llm bootstrap fail: missing argument <id>", {
            fix: 'usage: taskctl llm bootstrap fail <id> --reason "<text>"',
          });
        }
        if (typeof ctx.flags.reason !== "string" || ctx.flags.reason.trim() === "") {
          throw usageError("llm bootstrap fail: --reason <text> is required", {
            fix: 'pass --reason "<why bootstrap failed>"',
          });
        }
        const data = await ctx.client.post(
          `/api/v1/llm-routing/bootstrap/${encodeURIComponent(id)}/fail`,
          { reason: ctx.flags.reason },
        );
        return {
          data,
          human: `failed bootstrap ${id}: ${data.bootstrap?.last_error ?? ctx.flags.reason}`,
        };
      }

      if (action === "cancel") {
        const id = ctx.args.id;
        if (!id) {
          throw usageError("llm bootstrap cancel: missing argument <id>", {
            fix: "usage: taskctl llm bootstrap cancel <id>",
          });
        }
        const data = await ctx.client.post(
          `/api/v1/llm-routing/bootstrap/${encodeURIComponent(id)}/cancel`,
        );
        return {
          data,
          human: `canceled bootstrap ${id}`,
        };
      }

      // action === "run"
      if (ctx.args.id !== undefined) {
        throw usageError("llm bootstrap run: unexpected positional argument", {
          fix: "usage: taskctl llm bootstrap run [--lang zh|en] [--dry-run]",
        });
      }
      if (ctx.flags.kind !== undefined && !LLM_MODEL_ACTOR_KINDS.includes(ctx.flags.kind)) {
        throw usageError(`llm bootstrap run: --kind must be one of ${LLM_MODEL_ACTOR_KINDS.join(", ")}`, {
          fix: `pass --kind <${KIND_LIST}>`,
        });
      }
      const lang = ctx.flags.lang ?? LLM_ROUTING_BOOTSTRAP_LANG.EN;
      if (!LLM_ROUTING_BOOTSTRAP_LANGS.includes(lang)) {
        throw usageError(`llm bootstrap run: --lang must be one of ${LLM_ROUTING_BOOTSTRAP_LANGS.join(", ")}`, {
          fix: `pass --lang <${BOOTSTRAP_LANG_LIST}>`,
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
      const dryRun = ctx.flags.dryRun === true;

      const routing = await ctx.client.get("/api/v1/llm-routing");
      if (!dryRun && Array.isArray(routing.rules) && routing.rules.length > 0) {
        throw new DomainError(ERROR_CODE.ROUTING_RULES_NOT_EMPTY, {
          message: "routing rules already exist; clear them or pass --dry-run to preview",
        });
      }

      const { collectBootstrapContext, generateBootstrapRules } = await loadLlmBootstrap();

      // Keep CLI `run` talking to the board through `ctx.client` (no nested taskctl subprocess).
      const runAsyncBridge = async (_opts, _agent, args, options = {}) => {
        try {
          if (args[0] === "llm" && args[1] === "models" && args[2] === "sync") {
            const payload = JSON.parse(String(options.input ?? "{}"));
            const data = await ctx.client.post("/api/v1/llm-routing/models", payload);
            return { ok: true, data };
          }
          if (args[0] === "llm" && args[1] === "models" && args[2] === "list") {
            const data = await ctx.client.get("/api/v1/llm-routing");
            return { ok: true, data: { models_by_kind: data.models_by_kind } };
          }
          if (args[0] === "session" && args[1] === "list") {
            const ownerKindIdx = args.indexOf("--owner-kind");
            const limitIdx = args.indexOf("--limit");
            const data = await ctx.client.get("/api/v1/sessions", {
              query: {
                ...(ownerKindIdx !== -1 ? { owner_kind: args[ownerKindIdx + 1] } : {}),
                ...(limitIdx !== -1 ? { limit: args[limitIdx + 1] } : {}),
              },
            });
            return { ok: true, data };
          }
          return { ok: false, error: "unsupported bridge command" };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      };

      const context = await collectBootstrapContext({
        primaryKind,
        home,
        env,
        rolesDir: ctx.flags.rolesDir ?? null,
        stateDir,
        modelsByKind: routing.models_by_kind,
        dryRun,
        runAsync: runAsyncBridge,
      });

      const generated = await generateBootstrapRules({
        context,
        lang,
        primaryKind,
        env,
      });

      if (!generated.ok) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message: generated.error,
          details: { field: "bootstrap", dropped: generated.dropped },
        });
      }

      if (dryRun) {
        const human = table(
          ["rank", "id", "roles", "kinds", "labels", "target", "condition"],
          generated.rules.map((r, i) => [
            `#${i + 1}`,
            r.id,
            r.match_roles.length === 0 ? "*" : r.match_roles.join(","),
            r.match_kinds.length === 0 ? "*" : r.match_kinds.join(","),
            (r.match_labels ?? []).length === 0 ? "*" : r.match_labels.join(","),
            `${r.target_actor_kind}:${r.target_model}`,
            r.condition_prompt || "-",
          ]),
        );
        return {
          data: {
            dry_run: true,
            lang,
            probed_models: context.probed,
            rules: generated.rules,
            dropped: generated.dropped,
            context: {
              agents: context.agents,
              roles: context.roles,
              models_by_kind: context.models_by_kind,
            },
          },
          human: `dry-run: generated ${generated.rules.length} recommended rule(s)\n${human}`,
        };
      }

      const { bootstrap } = await ctx.client.post("/api/v1/llm-routing/bootstrap", { lang });
      try {
        const settled = await ctx.client.post(
          `/api/v1/llm-routing/bootstrap/${encodeURIComponent(bootstrap.id)}/complete`,
          { rules: generated.rules },
        );
        return {
          data: {
            dry_run: false,
            lang,
            probed_models: context.probed,
            dropped: generated.dropped,
            ...settled,
          },
          human: `bootstrapped ${settled.rules?.length ?? 0} routing rule(s) (id=${bootstrap.id})`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.client
          .post(`/api/v1/llm-routing/bootstrap/${encodeURIComponent(bootstrap.id)}/fail`, {
            reason: msg,
          })
          .catch(() => {});
        throw err;
      }
    },
  },
];
