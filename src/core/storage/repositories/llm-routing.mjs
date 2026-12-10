/**
 * LLM routing rules and per-platform model catalog repository (0017 / ADR 0055).
 *
 * `board.sqlite` is the single durable store for both `agent_kind_models` and
 * `llm_routing_rules`. Writes execute inside the caller's transaction so the
 * command layer appends the matching `llm_routing.updated` activity atomically.
 */

import { mapSqliteError } from "../sqlite-errors.mjs";

/** Decode a stored JSON string array defensively. */
function decodeStringArray(text) {
  if (typeof text !== "string" || text === "") return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** @param {object|null|undefined} row */
export function kindModelFromRow(row) {
  if (row === null || row === undefined) return null;
  return {
    actorKind: row.actor_kind,
    modelId: row.model_id,
    displayName: row.display_name || row.model_id,
    isDefault: Number(row.is_default) === 1,
    source: row.source,
    available: Number(row.available) === 1,
    updatedAt: row.updated_at,
  };
}

/** @param {object|null|undefined} row */
export function routingRuleFromRow(row) {
  if (row === null || row === undefined) return null;
  return {
    id: row.id,
    rank: Number(row.rank),
    enabled: Number(row.enabled) === 1,
    name: row.name ?? "",
    matchRoles: decodeStringArray(row.match_roles_json),
    matchKinds: decodeStringArray(row.match_kinds_json),
    conditionPrompt: row.condition_prompt ?? "",
    targetActorKind: row.target_actor_kind,
    targetModel: row.target_model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Canonical comparison key for idempotent model catalog diffing (ignores `updatedAt`). */
function modelTuple(entry) {
  return JSON.stringify([
    entry.actorKind,
    entry.modelId,
    entry.displayName,
    entry.isDefault ? 1 : 0,
    entry.source,
    entry.available ? 1 : 0,
  ]);
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createLlmRoutingRepository(db) {
  return {
    /**
     * List stored per-platform models, optionally narrowed to one `actorKind`.
     *
     * @param {{actorKind?: string}} [filter]
     */
    listModels(filter = {}) {
      if (typeof filter.actorKind === "string" && filter.actorKind !== "") {
        return db
          .prepare(
            `SELECT * FROM agent_kind_models
             WHERE actor_kind = ?
             ORDER BY is_default DESC, model_id ASC`,
          )
          .all(filter.actorKind)
          .map(kindModelFromRow);
      }
      return db
        .prepare(
          `SELECT * FROM agent_kind_models
           ORDER BY actor_kind ASC, is_default DESC, model_id ASC`,
        )
        .all()
        .map(kindModelFromRow);
    },

    /** List all routing rules in strict `rank ASC` order. */
    listRules() {
      return db
        .prepare("SELECT * FROM llm_routing_rules ORDER BY rank ASC")
        .all()
        .map(routingRuleFromRow);
    },

    /**
     * Atomically replace the entire `llm_routing_rules` table with `rules`
     * assigned contiguous `rank = 0..N-1`. Preserves `created_at` for any rule
     * id that already existed.
     *
     * Must be called inside a transaction.
     *
     * @param {Array<{id: string, rank: number, enabled: boolean, name: string, matchRoles: string[], matchKinds: string[], conditionPrompt: string, targetActorKind: string, targetModel: string}>} rules
     * @param {{now: string}} options
     */
    replaceRules(rules, { now }) {
      const priorCreated = new Map(
        db
          .prepare("SELECT id, created_at FROM llm_routing_rules")
          .all()
          .map((row) => [row.id, row.created_at]),
      );
      try {
        db.prepare("DELETE FROM llm_routing_rules").run();
        const insert = db.prepare(
          `INSERT INTO llm_routing_rules(
             id, rank, enabled, name, match_roles_json, match_kinds_json,
             condition_prompt, target_actor_kind, target_model, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const [rank, rule] of rules.entries()) {
          insert.run(
            rule.id,
            rank,
            rule.enabled ? 1 : 0,
            rule.name,
            JSON.stringify(rule.matchRoles),
            JSON.stringify(rule.matchKinds),
            rule.conditionPrompt,
            rule.targetActorKind,
            rule.targetModel,
            priorCreated.get(rule.id) ?? now,
            now,
          );
        }
      } catch (err) {
        throw mapSqliteError(err, { op: "llmRouting.replaceRules", table: "llm_routing_rules" });
      }
      return this.listRules();
    },

    /**
     * Idempotently sync the model catalog snapshot for every `actorKind` in
     * `actorKinds`. When the resulting rows for those platforms are byte-for-byte
     * identical to the stored snapshot (ignoring `updated_at`), leaves the table
     * untouched and reports `{ changed: false }`.
     *
     * Must be called inside a transaction.
     *
     * @param {Array<{actorKind: string, modelId: string, displayName: string, isDefault: boolean, source: string, available: boolean}>} entries
     * @param {{actorKinds: string[], now: string}} options
     */
    syncModels(entries, { actorKinds, now }) {
      const currentForScope = [];
      for (const kind of actorKinds) {
        for (const row of this.listModels({ actorKind: kind })) currentForScope.push(row);
      }
      const before = currentForScope.map(modelTuple).sort();
      const after = entries.map(modelTuple).sort();
      if (before.length === after.length && before.every((value, i) => value === after[i])) {
        return { changed: false, models: this.listModels() };
      }

      try {
        const byKind = new Map(actorKinds.map((kind) => [kind, []]));
        for (const entry of entries) byKind.get(entry.actorKind)?.push(entry);

        const upsert = db.prepare(
          `INSERT INTO agent_kind_models(
             actor_kind, model_id, display_name, is_default, source, available, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(actor_kind, model_id) DO UPDATE SET
             display_name = excluded.display_name,
             is_default   = excluded.is_default,
             source       = excluded.source,
             available    = excluded.available,
             updated_at   = excluded.updated_at`,
        );

        for (const [kind, list] of byKind) {
          if (list.length === 0) {
            db.prepare("DELETE FROM agent_kind_models WHERE actor_kind = ?").run(kind);
            continue;
          }
          const keepIds = list.map((entry) => entry.modelId);
          const placeholders = keepIds.map(() => "?").join(", ");
          db.prepare(
            `DELETE FROM agent_kind_models
             WHERE actor_kind = ? AND model_id NOT IN (${placeholders})`,
          ).run(kind, ...keepIds);

          for (const entry of list) {
            upsert.run(
              entry.actorKind,
              entry.modelId,
              entry.displayName,
              entry.isDefault ? 1 : 0,
              entry.source,
              entry.available ? 1 : 0,
              now,
            );
          }
        }
      } catch (err) {
        throw mapSqliteError(err, { op: "llmRouting.syncModels", table: "agent_kind_models" });
      }

      return { changed: true, models: this.listModels() };
    },
  };
}
