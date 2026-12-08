/**
 * Identifier helpers: internal UUIDs, deterministic session ids, human-readable
 * task identifiers and content hashes.
 *
 * `node:crypto` lives *here* rather than in `domain/` — the purity test forbids
 * `node:` specifiers in `src/core/domain/**`, and these are the utilities the
 * domain needs but cannot host.
 *
 * No I/O beyond the hash/random primitives.
 */

import { createHash, randomUUID } from "node:crypto";

import { IDENTIFIER_PAD, IDENTIFIER_PATTERN, SESSION_ID_NAMESPACE } from "./constants.mjs";

/**
 * The `meta` key a project's identifier prefix lives under (C-PREFIX-1 §7.2 (i)).
 *
 * A **reserved** key: the server owns it. Creation writes the normalized value
 * there; an update can neither replace it nor introduce one, because the numbers
 * on the cards already issued must not change under them. A client may *send* it
 * in a create body — that is the UI's only prefix input — but it is not part of
 * the wire projection, so nothing reads it back off a project (C-PREFIX-1 §7.4
 * makes that conditional on the sidebar monogram being ruled the prefix).
 *
 * It lives here, beside the function that reads it, rather than in
 * `constants.mjs`: `constants.mjs` is copied verbatim into the loop skill's
 * generated payload, and this key is not a name the CLI, the skill or the HTTP
 * surface share — it is internal to identifier handling.
 */
export const PROJECT_PREFIX_META_KEY = "prefix";

/** A fresh internal id (never shown to humans; `identifier` is the readable one). */
export function newId() {
  return randomUUID();
}

/**
 * RFC 4122 v5 (SHA-1, name-based) UUID.
 *
 * @param {string} name
 * @param {string} [namespace] uuid string
 * @returns {string}
 */
export function uuidv5(name, namespace = SESSION_ID_NAMESPACE) {
  const nsBytes = uuidToBytes(namespace);
  const digest = createHash("sha1").update(nsBytes).update(String(name), "utf8").digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  return bytesToUuid(bytes);
}

/**
 * Deterministic agent-session id: the natural key is `(task, seg, owner_kind, owner)`
 * (ADR 0049), so a resumed session keeps its id without a lookup while distinct
 * platforms running the same role on one card stay isolated. Omitting `ownerKind`
 * keeps the legacy 3-part derivation for callers that do not pass a platform kind.
 *
 * @param {string} taskId
 * @param {string} owner
 * @param {string} seg
 * @param {string|null|undefined} [ownerKind]
 */
export function sessionId(taskId, owner, seg, ownerKind) {
  if (typeof ownerKind === "string" && ownerKind.trim() !== "") {
    return uuidv5(`${taskId}\u0000${owner}\u0000${seg}\u0000${ownerKind.trim()}`);
  }
  return uuidv5(`${taskId}\u0000${owner}\u0000${seg}`);
}

/**
 * The shape a **new** project's identifier prefix must resolve to (M8): 1-4
 * characters of `A-Z` and `0-9`, checked after normalization. Creation
 * enforces it; the read path deliberately does not, so a seeded or imported row
 * whose prefix is longer or carries a dash (`MEERKAT-TASKPANEL`, `DEMO-X`)
 * keeps reading and minting exactly as it did before the rule existed.
 */
export const PROJECT_PREFIX_MAX = 4;
export const PROJECT_PREFIX_PATTERN = /^[A-Z0-9]{1,4}$/;

/** @param {unknown} value a **normalized** prefix (see `identifierPrefix`) */
export function isValidProjectPrefix(value) {
  return typeof value === "string" && PROJECT_PREFIX_PATTERN.test(value);
}

/**
 * Project id → identifier prefix. `meerkat-taskpanel` → `MEERKAT-TASKPANEL`, `demo_x` → `DEMO-X`.
 *
 * Deliberately a normalizer, not a validator: it must keep producing the token
 * legacy rows number their cards with. `isValidProjectPrefix` is the creation
 * rule applied to its result.
 *
 * @param {string} projectId
 */
export function identifierPrefix(projectId) {
  return String(projectId)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * A project's **effective identifier prefix** — the token its cards are
 * numbered with (C-PREFIX-1 M3).
 *
 * A project created with an explicit prefix carries it in
 * `meta[PROJECT_PREFIX_META_KEY]`, normalized at creation; a project without one
 * — every row that predates the slot, and every project the CLI creates from an
 * id — derives it from its id, exactly as before the slot existed. That fallback
 * is what keeps cards already on the board numbered the way they are.
 *
 * The stored value is re-normalized rather than trusted, so a row written by a
 * path that bypasses the create use-case (a hand-written row, a historical
 * import) still resolves to the same prefix the create use-case would have stored —
 * `identifierPrefix` is idempotent, so the normal path is unaffected.
 *
 * This is the **read** side and stays lenient. The 1-4 `[A-Z0-9]` rule
 * (`isValidProjectPrefix`) is a creation gate, so a legacy long or hyphenated
 * token keeps its numbers; only a *new* project is held to the narrower shape.
 *
 * @param {{id: string, meta?: object|null}} project
 */
export function projectPrefix(project) {
  const stored = project?.meta?.[PROJECT_PREFIX_META_KEY];
  const normalized = typeof stored === "string" ? identifierPrefix(stored) : "";
  return normalized === "" ? identifierPrefix(project?.id ?? "") : normalized;
}

/**
 * `PROJ-0007` — the per-project counter is allocated inside the write
 * transaction (`projects.allocateIdentifier`), so ids never repeat.
 *
 * @param {string} projectId
 * @param {number} serial 1-based
 */
export function formatIdentifier(projectId, serial) {
  const n = Number(serial);
  if (!Number.isInteger(n) || n < 1) {
    throw new TypeError(`formatIdentifier: serial must be a positive integer, got ${serial}`);
  }
  return `${identifierPrefix(projectId)}-${String(n).padStart(IDENTIFIER_PAD, "0")}`;
}

/**
 * Deliberately permissive: hand-written legacy cards (`T-20261008-230500-slug`)
 * must import unchanged (F2). It only rejects what could never be an id.
 *
 * @param {unknown} value
 */
export function isValidIdentifier(value) {
  return typeof value === "string" && IDENTIFIER_PATTERN.test(value);
}

/** sha256 hex of a string or buffer. */
export function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Stable content hash of a JSON-ish value: keys are sorted so the hash does not
 * depend on key order (used for md `source_hash` idempotency).
 * @param {unknown} value
 */
export function contentHash(value) {
  return sha256Hex(stableStringify(value));
}

/**
 * JSON.stringify with sorted object keys and a cycle guard.
 * @param {unknown} value
 */
export function stableStringify(value) {
  const seen = new WeakSet();
  const walk = (node) => {
    if (node === null || typeof node !== "object") return node;
    if (seen.has(node)) throw new TypeError("stableStringify: circular structure");
    seen.add(node);
    if (Array.isArray(node)) return node.map(walk);
    const out = {};
    for (const key of Object.keys(node).sort()) out[key] = walk(node[key]);
    seen.delete(node);
    return out;
  };
  return JSON.stringify(walk(value));
}

/** @param {string} uuid */
function uuidToBytes(uuid) {
  const hex = String(uuid).replace(/-/g, "");
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
    throw new TypeError(`uuidv5: ${JSON.stringify(uuid)} is not a UUID`);
  }
  return Buffer.from(hex, "hex");
}

/** @param {Uint8Array} bytes 16 bytes */
function bytesToUuid(bytes) {
  const hex = Buffer.from(bytes).toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}
