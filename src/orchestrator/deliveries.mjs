/**
 * The 待交付 (pending delivery) store — TP-0576.
 *
 * A card turn's terminal state and its delivery report are persisted here
 * **before** the queue row walks terminal, so "the row is terminal" always
 * implies "the witness exists". A crash inside that window leaves the record;
 * the redelivery drain (补交付, `session.mjs`) applies what the crash
 * interrupted and unlinks the record — the unlink is the delivery commit.
 *
 * One record file per queue row id (`<card>-<role>.json`, deterministic), so a
 * later round's record overwrites a stale one: last-writer-wins, monotonic by
 * round. The shape mirrors `interrupts/` — atomic writes, a directory scan,
 * corrupt files removed and reported.
 *
 * Files, not SQLite: the loop state is atomically-rewritten JSON under one
 * file lock; the queue walk it orders is itself a JSON write, so a staging
 * table could never share a transaction with it (ADR 0045). Node builtins
 * only; no network, no dependencies.
 */

import { mkdirSync, readFileSync, readdirSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BLOCKED_REASON } from "../foundation/board-vocabulary.mjs";
import { STATE_FILES } from "../foundation/loop-state.mjs";

import { WORKER_TRANSCRIPT_TURN_CHARS } from "./worker-session.mjs";

/** The outcomes a record carries — the walks that have a consequence to lose. */
export const DELIVERY_OUTCOMES = Object.freeze(["completed", "failed"]);

/** The record file for one queue row id. */
function deliveryFile(stateDir, id) {
  return join(deliveriesDir(stateDir), `${id}.json`);
}

/** @param {string} stateDir */
export function deliveriesDir(stateDir) {
  return join(String(stateDir), STATE_FILES.deliveries);
}

/**
 * Normalise one record, or return `null` when it cannot be trusted.
 *
 * `id`, `card` and a known `outcome` are load-bearing: the drain keys on the
 * first, reports on the second, and decides by the third. An `id` must be a
 * plain file name — it names the record file.
 *
 * @param {object} record
 * @returns {object|null}
 */
function normaliseDeliveryRecord(record) {
  const value = record !== null && typeof record === "object" ? record : {};
  const id = typeof value.id === "string" ? value.id.trim() : "";
  const card = typeof value.card === "string" ? value.card.trim() : "";
  const outcome = typeof value.outcome === "string" ? value.outcome : "";
  if (id === "" || card === "" || !DELIVERY_OUTCOMES.includes(outcome)) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
  const holdRaw = value.hold !== null && typeof value.hold === "object" ? value.hold : null;
  const code = holdRaw === null ? null : typeof holdRaw.code === "string" ? holdRaw.code.trim() : "";
  if (holdRaw !== null && code === "") return null;
  return {
    version: 1,
    id,
    card,
    role: typeof value.role === "string" && value.role !== "" ? value.role : "worker",
    round: Number.isFinite(Number(value.round)) && Number(value.round) > 0 ? Number(value.round) : 1,
    outcome,
    // The delivery report, clipped to the same bound as the transcript turn
    // that produced it — one bound for one artifact.
    report:
      typeof value.report === "string" && value.report !== ""
        ? value.report.slice(0, WORKER_TRANSCRIPT_TURN_CHARS)
        : null,
    error: typeof value.error === "string" && value.error !== "" ? value.error : null,
    hold:
      holdRaw === null
        ? null
        : {
            code,
            blockedReason:
              typeof holdRaw.blockedReason === "string" && holdRaw.blockedReason !== ""
                ? holdRaw.blockedReason
                : BLOCKED_REASON.RESOURCE,
          },
    sessionKey: typeof value.sessionKey === "string" && value.sessionKey !== "" ? value.sessionKey : null,
    actorKind: typeof value.actorKind === "string" && value.actorKind !== "" ? value.actorKind : null,
    attempts: Number.isInteger(Number(value.attempts)) && Number(value.attempts) > 0 ? Number(value.attempts) : null,
    at: typeof value.at === "string" && value.at !== "" ? value.at : new Date().toISOString(),
  };
}

/**
 * Atomically write one pending-delivery record (temp + rename, the queue's
 * pattern). The caller writes it inside the queue lock, before the row's
 * terminal mutation.
 *
 * @param {string} stateDir
 * @param {object} record
 * @returns {{ok: boolean, file: string|null, error: string|null}}
 */
export function writeDeliveryRecord(stateDir, record) {
  const normalised = normaliseDeliveryRecord(record);
  if (normalised === null) {
    return { ok: false, file: null, error: `refused an undeliverable record: ${JSON.stringify(record)}` };
  }
  const dir = deliveriesDir(stateDir);
  const file = deliveryFile(stateDir, normalised.id);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(normalised, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
    return { ok: true, file, error: null };
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // A stale temp file must not hide the real write error.
    }
    return { ok: false, file: null, error: `${file}: ${err.message}` };
  }
}

/**
 * Read the whole record directory once.
 *
 * A corrupt file is removed and reported — the same rule as `interrupts/`:
 * it can never match a row, and keeping it would tax every later scan. The
 * caller owns the log.
 *
 * @param {string} stateDir
 * @returns {{records: object[], corrupt: string[]}}
 */
export function readDeliveryRecords(stateDir) {
  const index = { records: [], corrupt: [] };
  const dir = deliveriesDir(stateDir);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return index;
  }
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const file = join(dir, name);
    let raw;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      rmSync(file, { force: true });
      index.corrupt.push(file);
      continue;
    }
    const record = normaliseDeliveryRecord(raw);
    if (record === null) {
      rmSync(file, { force: true });
      index.corrupt.push(file);
      continue;
    }
    index.records.push({ ...record, file });
  }
  return index;
}

/**
 * Remove a delivered record — the redelivery's commit point. A missing file is
 * a success: the record was already consumed.
 *
 * @param {string} stateDir
 * @param {string} id
 * @returns {{ok: boolean, error: string|null}}
 */
export function removeDeliveryRecord(stateDir, id) {
  const file = deliveryFile(stateDir, String(id ?? ""));
  try {
    rmSync(file, { force: true });
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: `${file}: ${err.message}` };
  }
}
